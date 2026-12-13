import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { isImeKey } from './keyboard';
import { poll } from './poll';
import { completeReply } from './rpc';
import { editPollMs, stopEditWarning } from './edit-status.js';
import { duplicateUploadName } from './upload-draft.js';

const unconfirmed = {
  edit: '无法确认编辑器是否已打开，请核对编辑同步状态。',
  stop: '无法确认同步是否已停止，请核对编辑同步状态。',
  upload: '无法确认上传结果，请先核对上传目标。',
};
type FileAction = 'list' | 'status' | 'download' | keyof typeof unconfirmed;

interface Entry {
  name: string;
  path: string;
  type: string;
  size: number;
  mtime: number;
  mode?: unknown;
  uid?: unknown;
  gid?: unknown;
}
interface Edit {
  remotePath: string;
  file: string;
  status: string;
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
// The same path drives React keys and remote actions. Reject ambiguous lists as a unit.
function readRows<T>(
  value: unknown,
  valid: (row: unknown) => row is T,
  path: (row: T) => string,
  error: string,
): T[] {
  if (!Array.isArray(value)) throw new Error(error);
  const seen = new Set<string>();
  for (const row of value) {
    if (!valid(row)) throw new Error(error);
    const key = path(row);
    if (seen.has(key)) throw new Error(error);
    seen.add(key);
  }
  return value;
}
function directoryPath(target: string) {
  const parts: string[] = [];
  for (const part of target.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return '/' + parts.join('/');
}
function entryPath(directory: string, name: string) {
  return directory === '/' ? '/' + name : directory + '/' + name;
}

export function readEntries(value: unknown, directory: string): Entry[] {
  return readRows(
    value,
    (e): e is Entry =>
      record(e) &&
      typeof e.name === 'string' &&
      e.name !== '' &&
      e.name !== '.' &&
      e.name !== '..' &&
      !e.name.includes('/') &&
      e.path === entryPath(directory, e.name) &&
      typeof e.type === 'string' &&
      Number.isFinite(e.size) &&
      Number.isFinite(e.mtime),
    (e) => e.path,
    '目录数据无效，已保留上次读取的内容。',
  );
}

// A successful refresh must still confirm the listing. Reuse the existing sort
// and search only when every validated row and its metadata match in order.
export function reconcileEntries(current: Entry[], next: Entry[]) {
  if (current.length !== next.length) return next;
  for (let i = 0; i < current.length; i++) {
    const a = current[i],
      b = next[i];
    if (
      a.path !== b.path ||
      a.name !== b.name ||
      a.type !== b.type ||
      a.size !== b.size ||
      a.mtime !== b.mtime ||
      a.mode !== b.mode ||
      a.uid !== b.uid ||
      a.gid !== b.gid
    )
      return next;
  }
  return current;
}

function readEdits(value: unknown): Edit[] {
  return readRows(
    value,
    (e): e is Edit =>
      record(e) &&
      typeof e.remotePath === 'string' &&
      typeof e.file === 'string' &&
      typeof e.status === 'string',
    (e) => e.remotePath,
    '无法确认编辑状态。',
  );
}
// Make collapsed whitespace and invisible direction changes visible in labels only.
export function fileLabel(name: string) {
  const invisible = /[\p{Bidi_Control}\u200b\ufeff]/gu;
  if (!/^"|^\s|\s$| {2}|[\t\r\n]/.test(name) && !invisible.test(name)) return name;
  return JSON.stringify(name)
    .replace(invisible, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
    .replaceAll('␣', '\\u2423')
    .replaceAll(' ', '␣');
}
function pathLabel(path: string) {
  return path.split('/').map(fileLabel).join('/');
}
function prepareUpload(files: File[], destination: string) {
  const duplicate = duplicateUploadName(files);
  return {
    destination,
    duplicate: duplicate === undefined ? undefined : fileLabel(duplicate),
    files: files.map((file) => ({
      file,
      label: fileLabel(file.name),
      path: entryPath(destination, file.name),
    })),
  };
}
const fileNameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function fileKind(type: string) {
  return type === 'file' || type === 'directory' || type === 'link' ? type : 'other';
}
function knownTime(ms: number) {
  return ms !== 0 && Math.abs(ms) <= 8.64e15; // Date range; zero denotes missing metadata.
}
function compareMetadata(a: Entry, b: Entry, order: string) {
  if (order === 'size') return b.size - a.size;
  if (order !== 'mtime' && order !== 'oldest') return 0;
  const left = knownTime(a.mtime);
  const right = knownTime(b.mtime);
  if (!left || !right) return Number(right) - Number(left);
  return order === 'oldest' ? a.mtime - b.mtime : b.mtime - a.mtime;
}
function compareEntries(a: Entry, b: Entry, order: string) {
  return (
    Number(b.type === 'directory') - Number(a.type === 'directory') ||
    compareMetadata(a, b, order) ||
    fileNameOrder.compare(a.name, b.name) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );
}
function size(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '大小未知';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return bytes.toFixed(index === 0 ? 0 : 1) + ' ' + units[index];
}
const listingDate = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'shortOffset',
});
function unsigned(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function modificationLabel(mtime: number) {
  return knownTime(mtime) ? listingDate.format(mtime) : '';
}
export function fileDetails(
  { mtime, mode, uid, gid, type, size }: Entry,
  modified = modificationLabel(mtime),
) {
  const permissions =
    unsigned(mode) && mode <= 0xffff ? (mode & 0o7777).toString(8).padStart(4, '0') : '未知';
  const bytes = type === 'file' && unsigned(size) && size >= 1024 ? ` · ${size} 字节` : '';
  return `修改 ${modified || '未知'} · 权限 ${permissions} · UID ${unsigned(uid) ? uid : '未知'} · GID ${unsigned(gid) ? gid : '未知'}${bytes}`;
}
export function fileSizeSummary(entries: readonly Entry[]) {
  let bytes: number | null = null;
  for (const entry of entries) {
    if (entry.type !== 'file') continue;
    if (entry.size < 0) return '大小未知';
    bytes = (bytes ?? 0) + entry.size;
  }
  return bytes === null ? null : size(bytes);
}
type FileControls = {
  busy: boolean;
  showDetails: boolean;
  visit: (path: string) => void;
  copyPath: (path: string, success: string, failure: string) => void;
  changeEdit: (action: 'edit', path: string) => void;
  download: (entry: Entry) => void;
};

const FileRows = memo(function FileRows({
  entries,
  limit,
  ...controls
}: FileControls & { entries: Entry[]; limit: number }) {
  return entries
    .slice(0, limit)
    .map((entry) => <FileRow key={entry.path} entry={entry} {...controls} />);
});

const FileRow = memo(function FileRow({
  entry,
  busy,
  showDetails,
  visit,
  copyPath,
  changeEdit,
  download,
}: FileControls & { entry: Entry }) {
  const time = entry.type === 'directory' && !showDetails ? 0 : entry.mtime;
  const modified = useMemo(() => modificationLabel(time), [time]);

  const label = fileLabel(entry.name);
  return (
    <div tabIndex={-1}>
      {entry.type === 'directory' ? (
        <button type="button" title={label} disabled={busy} onClick={() => visit(entry.path)}>
          <span aria-hidden="true">📁</span>
          {label}
        </button>
      ) : (
        <div className="file-name" title={label + (modified ? ' · ' + modified : '')}>
          <span aria-hidden="true">
            {entry.type === 'file' ? '📄' : entry.type === 'link' ? '↗' : '◇'}
          </span>
          {label}
        </div>
      )}
      {entry.type !== 'directory' && (
        <small>
          {entry.type === 'file'
            ? size(entry.size)
            : entry.type === 'link'
              ? '符号链接'
              : '其他条目'}
        </small>
      )}
      {(entry.type === 'file' || entry.type === 'directory') && (
        <button
          type="button"
          aria-label={'复制路径 ' + label}
          title="复制完整远程路径"
          onClick={() =>
            copyPath(
              entry.path,
              entry.type === 'directory' ? '已复制目录路径。' : '已复制文件路径。',
              '无法访问剪贴板。',
            )
          }
        >
          路径
        </button>
      )}
      {entry.type === 'file' && (
        <>
          <button
            type="button"
            disabled={busy}
            aria-label={'编辑 ' + label}
            title="打开本机编辑器，保存会同步到远端"
            onClick={() => changeEdit('edit', entry.path)}
          >
            编辑
          </button>
          <button
            disabled={busy}
            aria-label={'下载 ' + label}
            title="下载"
            onClick={() => download(entry)}
          >
            ↓
          </button>
        </>
      )}
      {showDetails && <small className="file-details">{fileDetails(entry, modified)}</small>}
    </div>
  );
});

const DirectoryNavigation = memo(function DirectoryNavigation({
  visited,
  busy,
  visit,
  copyPath,
}: {
  visited: readonly string[];
  busy: boolean;
  visit: (path: string) => void;
  copyPath: (path: string, success: string, failure: string) => void;
}) {
  const [dir = '/', ...recentDirs] = visited;
  const previousDir = recentDirs[0];
  // Slice the original canonical path, not the escaped labels, at segment boundaries.
  const crumbs = useMemo(
    () =>
      Array.from(dir.matchAll(/[^/]+/g), (match) => ({
        destination: dir.slice(0, match.index + match[0].length),
        label: fileLabel(match[0]),
      })),
    [dir],
  );
  return (
    <nav className="file-path" aria-label="目录导航">
      {previousDir && (
        <button
          type="button"
          disabled={busy}
          title={pathLabel(previousDir)}
          onClick={() => visit(previousDir)}
        >
          返回上一目录
        </button>
      )}
      {recentDirs.length > 1 && (
        <select
          aria-label="最近访问的目录"
          value=""
          disabled={busy}
          onChange={(event) => visit(event.target.value)}
        >
          <option value="" disabled>
            最近目录
          </option>
          {recentDirs.map((item) => (
            <option key={item} value={item}>
              {pathLabel(item)}
            </option>
          ))}
        </select>
      )}
      <button type="button" disabled={busy || dir === '/'} onClick={() => visit('/')}>
        根目录
      </button>
      <button
        type="button"
        onClick={() => copyPath(dir, '已复制当前目录。', '无法访问剪贴板，请手动复制目录。')}
      >
        复制目录
      </button>
      {crumbs.map(({ destination, label }) => (
        <button
          key={destination}
          type="button"
          aria-current={destination === dir ? 'location' : undefined}
          disabled={busy || destination === dir}
          onClick={() => visit(destination)}
        >
          {label}
        </button>
      ))}
    </nav>
  );
});

const noFilters = { filter: '', entryType: 'all' };
const firstPage = { ...noFilters, sortOrder: 'name', rowLimit: 100 };
function updateListing(view: typeof firstPage, change: Partial<typeof firstPage> | 'more') {
  return change === 'more'
    ? { ...view, rowLimit: view.rowLimit + firstPage.rowLimit }
    : { ...view, ...change, rowLimit: firstPage.rowLimit };
}

export function FilePanel({
  asset,
  token,
  online,
  login,
}: {
  asset: string;
  token: string;
  online: boolean;
  login: () => void;
}) {
  const listedDir = useRef('/');
  const [visitedDirs, setVisitedDirs] = useState<string[]>([]);
  const dir = visitedDirs[0] ?? '/';
  const [path, setPath] = useState('/');
  const pathDraft = useRef<symbol | undefined>(undefined);
  const [entries, setEntries] = useReducer(reconcileEntries, []);
  const [listingConfirmed, setListingConfirmed] = useState(false);
  const filterInput = useRef<HTMLInputElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [{ filter, entryType, sortOrder, rowLimit }, changeView] = useReducer(
    updateListing,
    firstPage,
  );
  const fileList = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (fileList.current) fileList.current.scrollTop = 0;
  }, [filter, entryType, sortOrder]);
  const focusRow = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const index = focusRow.current;
    focusRow.current = undefined;
    if (index === undefined) return;
    const row = fileList.current?.children[index];
    if (row instanceof HTMLDivElement) row.focus();
  }, [rowLimit]);
  const [edits, setEdits] = useState<Edit[]>([]);
  const [error, setError] = useState('');
  const [failedList, setFailedList] = useState<{ target: string; draft?: symbol }>();
  const [copyMessage, setCopyMessage] = useState('');
  const copyRevision = useRef(0);
  const copyPath = useCallback(async (value: string, success: string, failure: string) => {
    const revision = ++copyRevision.current;
    setCopyMessage('');
    try {
      await navigator.clipboard.writeText(value);
      if (revision === copyRevision.current) setCopyMessage(success);
    } catch {
      if (revision === copyRevision.current) setCopyMessage(failure);
    }
  }, []);
  const [uploadResult, setUploadResult] = useState<{
    destination: string;
    message: string;
    refreshWarning?: string;
  }>();
  const stopAfterCurrent = useRef(false);
  const [uploadDraft, setUploadDraft] = useState<ReturnType<typeof prepareUpload>>();
  const [checkedAt, setCheckedAt] = useState<number>();
  const [statusUnavailable, setStatusUnavailable] = useState(false);
  const [statusRevision, setStatusRevision] = useState(0);
  const [busy, setBusy] = useState('');
  const [collapsed, collapse] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const actionPending = useRef(false);
  const pendingRefresh = useRef<() => Promise<void>>(undefined);
  const listing = useRef<AbortController>(undefined);
  const activeTransfer = useRef<AbortController>(undefined);
  const [stopAction, setStopAction] = useState<'download' | 'batch'>();
  useEffect(() => () => activeTransfer.current?.abort(), [online]);
  const request = useCallback(
    async (action: FileAction, remotePath: string, signal?: AbortSignal, file?: File) => {
      const res = await fetch('/api/files', {
        method: 'POST',
        headers: {
          'x-file-request': encodeURIComponent(
            JSON.stringify({ asset, leaseToken: token, action, remotePath }),
          ),
          ...(file ? { 'Content-Type': 'application/octet-stream' } : {}),
        },
        body: file,
        signal,
      });
      if (!res.ok) {
        const failure: unknown = await res.json().catch(() => undefined);
        const message = record(failure) && record(failure.error) && failure.error.message;
        throw new Error(
          typeof message === 'string' && message ? message : '文件操作失败，请检查连接后重试。',
        );
      }
      const complete = completeReply(res);
      if (action === 'download') {
        if (
          !complete ||
          res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !==
            'application/octet-stream'
        ) {
          throw new Error('未收到有效文件，请检查连接后重试。');
        }
        const blob = await res.blob();
        signal?.throwIfAborted();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = remotePath.split('/').pop()!;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
        return;
      }
      const data: unknown = complete ? await res.json().catch(() => undefined) : undefined;
      if (action === 'list' || action === 'status') return data;
      // Each mutation has a single-field receipt. Never advance on a partial or conflicting reply.
      if (
        !record(data) ||
        Object.keys(data).length !== 1 ||
        (action === 'edit' ? typeof data.file !== 'string' || !data.file.trim() : data.ok !== true)
      )
        throw new Error(unconfirmed[action]);
    },
    [asset, token],
  );
  const perform = useCallback(async (message: string, task: () => Promise<void>) => {
    if (actionPending.current) return;
    actionPending.current = true;
    setBusy(message);
    setError('');
    setFailedList(undefined);
    try {
      let next: (() => Promise<void>) | undefined = task;
      while (next) {
        try {
          await next();
        } catch (e) {
          const failure = String(e instanceof Error ? e.message : e);
          setError((previous) => (previous ? previous + ' · ' + failure : failure));
        }
        next = pendingRefresh.current;
        pendingRefresh.current = undefined;
        if (next) setBusy('正在读取目录…');
      }
    } finally {
      actionPending.current = false;
      setBusy('');
    }
  }, []);
  const list = useCallback(
    async (target: string, submittedDraft?: symbol) => {
      const normalized = directoryPath(target);
      const signal = listing.current?.signal;
      if (!signal || signal.aborted) return;
      let items: Entry[] | undefined;
      try {
        items = readEntries(await request('list', normalized, signal), normalized);
      } catch (error) {
        // Keep failed destinations editable. A cancelled visit instead resumes the
        // last confirmed directory on reconnect, unless the user typed a newer draft.
        if (!signal.aborted) {
          if (normalized === listedDir.current) setListingConfirmed(false);
          setFailedList({ target: normalized, draft: submittedDraft });
          throw error;
        }
      }
      if (pathDraft.current === submittedDraft) pathDraft.current = undefined;
      if (signal.aborted || !items) return;
      setEntries(items);
      setListingConfirmed(true);
      setUploadResult((result) =>
        result?.refreshWarning && result.destination === normalized
          ? { destination: normalized, message: result.message }
          : result,
      );
      if (listedDir.current !== normalized) changeView(noFilters);
      // Include the current directory only after a successful read, even for the initial root.
      setVisitedDirs((recent) =>
        recent[0] === normalized
          ? recent
          : [normalized, ...recent.filter((item) => item !== normalized)].slice(0, 11),
      );
      listedDir.current = normalized;
      copyRevision.current++;
      setCopyMessage('');
      if (!pathDraft.current) setPath(normalized);
    },
    [request],
  );
  const visit = useCallback(
    (target: string) => perform('正在读取目录…', () => list(target, pathDraft.current)),
    [perform, list],
  );
  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    listing.current = controller;
    // A reconnect may precede completion of another action. Queue only the read.
    const refresh = () => list(listedDir.current);
    if (actionPending.current) pendingRefresh.current = refresh;
    else void perform('正在读取目录…', refresh);
    return () => {
      controller.abort();
      pendingRefresh.current = undefined;
    };
  }, [online, perform, list]);
  useEffect(() => {
    setCheckedAt(undefined);
    if (!online || collapsed) return;
    return poll(
      editPollMs,
      'now',
      (signal) => request('status', '/', signal),
      (value, startedAt) => {
        setEdits(readEdits(value));
        setCheckedAt(startedAt);
        setStatusUnavailable(false);
      },
      () => {
        setCheckedAt(undefined);
        setStatusUnavailable(true);
      },
    );
  }, [request, online, collapsed, statusRevision]);
  // perform serializes user actions. Only one transfer can own cancellation at a time.
  const transfer = useCallback(
    (message: string, task: (signal: AbortSignal) => Promise<void>) => {
      return perform(message, async () => {
        const controller = new AbortController();
        activeTransfer.current = controller;
        try {
          await task(controller.signal);
        } finally {
          activeTransfer.current = undefined;
          setStopAction(undefined);
        }
      });
    },
    [perform],
  );
  const download = useCallback(
    (entry: Entry) => {
      return transfer('正在下载：' + fileLabel(entry.name), async (signal) => {
        setStopAction('download');
        try {
          await request('download', entry.path, signal);
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      });
    },
    [request, transfer],
  );
  function confirmUpload() {
    if (!uploadDraft || uploadDraft.duplicate !== undefined) return;
    const { files, destination } = uploadDraft;
    setUploadDraft(undefined);
    return transfer('正在上传…', async (signal) => {
      setUploadResult(undefined);
      // Even an unacknowledged upload may have changed this directory.
      if (destination === listedDir.current) setListingConfirmed(false);
      const reportUpload = (message: string) => setUploadResult({ destination, message });
      stopAfterCurrent.current = false;
      let completed = 0;
      for (const { file, label, path } of files) {
        try {
          signal.throwIfAborted();
          setBusy(
            `正在上传第 ${completed + 1}/${files.length} 个文件：${label}（${size(file.size)}）`,
          );
          setStopAction(completed + 1 < files.length ? 'batch' : undefined);
          await request('upload', path, signal, file);
          completed++;
          if (stopAfterCurrent.current) break;
        } catch (error) {
          reportUpload(
            `已确认上传 ${completed}/${files.length} 个。${label} 未确认，其余文件没有继续上传；请核对上传目标。`,
          );
          throw error;
        }
      }
      signal.throwIfAborted();
      const success =
        completed < files.length
          ? `已确认上传 ${completed}/${files.length} 个，已停止上传剩余文件`
          : files.length === 1
            ? `${files[0].label} 已上传`
            : `${completed} 个文件已上传`;
      reportUpload(success + '。');
      setBusy('正在刷新目录…');
      try {
        if (listedDir.current === destination) await list(destination);
      } catch {
        setUploadResult({
          destination,
          message: success + '。',
          refreshWarning: success + '，但目录未刷新。请重新查看上传目录，不必再上传。',
        });
      }
    });
  }
  const changeEdit = useCallback(
    (action: 'edit' | 'stop', remotePath: string) => {
      return perform(action === 'edit' ? '正在打开…' : '停止中…', async () => {
        try {
          await request(action, remotePath);
        } finally {
          // The server may have applied the change even if its reply was lost.
          setStatusRevision((n) => n + 1);
        }
      });
    },
    [perform, request],
  );
  const term = filter.trim().toLowerCase();
  const sorted = useMemo(
    () => entries.slice().sort((a, b) => compareEntries(a, b, sortOrder)),
    [entries, sortOrder],
  );
  const searching = Boolean(term);
  const isFiltered = searching || entryType !== 'all';
  const candidates = useMemo(
    () =>
      entryType === 'all' ? sorted : sorted.filter((entry) => fileKind(entry.type) === entryType),
    [sorted, entryType],
  );
  // Keep folded names only for the duration of an active search in this listing.
  const names = useMemo(
    () => (searching ? candidates.map((entry) => entry.name.toLowerCase()) : undefined),
    [candidates, searching],
  );
  const visible = useMemo(
    () => (names ? candidates.filter((_, i) => names[i].includes(term)) : candidates),
    [candidates, names, term],
  );
  const totalSize = useMemo(() => fileSizeSummary(visible), [visible]);
  const counts = useMemo(() => {
    const result = { directory: 0, file: 0, link: 0, other: 0 };
    for (const entry of entries) result[fileKind(entry.type)]++;
    return result;
  }, [entries]);
  const retryLabel = failedList && pathLabel(failedList.target);
  const canVisit = Boolean(path.trim()) && path !== dir;
  if (collapsed)
    return (
      <button className="file-toggle" onClick={() => collapse(false)}>
        SFTP ‹{edits.length > 0 && ` · 上次检查：${edits.length} 项编辑`}
      </button>
    );
  return (
    <aside className="files" aria-label="SFTP 文件">
      <header>
        <strong>SFTP</strong>
        <span>{online ? '远程文件' : '等待登录'}</span>
        {online && (
          <label>
            <input
              type="checkbox"
              checked={showDetails}
              onChange={(event) => setShowDetails(event.target.checked)}
            />
            显示详情
          </label>
        )}
        <button onClick={() => collapse(true)} aria-label="收起文件面板">
          ›
        </button>
      </header>
      {!online ? (
        <button onClick={login}>登录门户以连接 SFTP</button>
      ) : (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (canVisit) void visit(path.startsWith('/') ? path : dir + '/' + path);
            }}
          >
            <button
              type="button"
              title="上级目录"
              disabled={!!busy || dir === '/'}
              onClick={() => visit(dir + '/..')}
            >
              ↑
            </button>
            <input
              aria-label="远程目录"
              title="Enter 打开目录，Esc 恢复当前路径"
              onKeyDown={(event) => {
                if (event.key !== 'Escape' || isImeKey(event.nativeEvent)) return;
                pathDraft.current = undefined;
                setPath(dir);
              }}
              value={path}
              onChange={(e) => {
                pathDraft.current = Symbol();
                setPath(e.target.value);
              }}
            />
            <button type="submit" disabled={!!busy || !canVisit}>
              打开
            </button>
            <button
              type="button"
              ref={refreshButton}
              disabled={!!busy}
              onClick={() => perform('正在读取目录…', () => list(dir))}
            >
              刷新
            </button>
            <input
              hidden
              type="file"
              multiple
              ref={input}
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = '';
                if (files.length) setUploadDraft(prepareUpload(files, dir));
              }}
            />
            <button
              type="button"
              className="primary"
              disabled={!!busy}
              onClick={() => input.current?.click()}
            >
              选择上传文件
            </button>
          </form>
          {uploadDraft && (
            <div className="upload-preview">
              <p>
                待上传：{uploadDraft.files.map((item) => item.label).join('、')} →{' '}
                {pathLabel(uploadDraft.destination)}
              </p>
              {uploadDraft.duplicate !== undefined && (
                <small role="alert">
                  文件名重复：{uploadDraft.duplicate}。请重新选择文件，避免上传到同一路径。
                </small>
              )}
              <button type="button" disabled={!!busy} onClick={() => setUploadDraft(undefined)}>
                取消上传
              </button>
              <button
                type="button"
                disabled={!!busy || uploadDraft.duplicate !== undefined}
                onClick={confirmUpload}
              >
                确认上传
              </button>
            </div>
          )}
          <DirectoryNavigation
            visited={visitedDirs}
            busy={!!busy}
            visit={visit}
            copyPath={copyPath}
          />
          {listingConfirmed ? (
            <small>
              {counts.directory} 个目录 · {counts.file} 个文件
              {counts.link > 0 && ` · ${counts.link} 个符号链接`}
              {counts.other > 0 && ` · ${counts.other} 个其他条目`} · 共 {entries.length} 项
              {isFiltered && ` · 匹配 ${visible.length} 项`}
              {totalSize && ` · ${isFiltered ? '匹配' : ''}文件合计 ${totalSize}`}
            </small>
          ) : (
            !busy && (
              <small role="status">
                {entries.length
                  ? '目录内容待确认，显示上次读取的列表。'
                  : '目录内容待确认，请刷新。'}
              </small>
            )
          )}
          {busy && <small role="status">{busy}</small>}
          {stopAction === 'download' && (
            <button type="button" onClick={() => activeTransfer.current?.abort()}>
              取消下载
            </button>
          )}
          {stopAction === 'batch' && (
            <button
              type="button"
              onClick={() => {
                stopAfterCurrent.current = true;
                setStopAction(undefined);
                setBusy('正在等待当前文件的上传结果，不再上传剩余文件。');
              }}
            >
              当前文件结束后停止上传
            </button>
          )}
          {copyMessage && <small role="status">{copyMessage}</small>}
          {uploadResult && (
            <>
              <small role="status">
                <span>{uploadResult.refreshWarning ?? uploadResult.message}</span>
                {uploadResult.destination !== dir && (
                  <> 上传目标：{pathLabel(uploadResult.destination)}</>
                )}
              </small>
              {uploadResult.destination !== dir && (
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => visit(uploadResult.destination)}
                >
                  查看上传目录
                </button>
              )}
            </>
          )}
          {entries.length > 0 && (
            <>
              <input
                type="search"
                ref={filterInput}
                aria-label="筛选当前目录文件"
                placeholder="按名称筛选当前目录"
                value={filter}
                onChange={(event) => changeView({ filter: event.target.value })}
              />
              <select
                aria-label="文件排序"
                value={sortOrder}
                onChange={(event) => changeView({ sortOrder: event.target.value })}
              >
                <option value="name">名称</option>
                <option value="size">大小（降序）</option>
                <option value="mtime">修改时间（最新优先）</option>
                <option value="oldest">修改时间（最早优先）</option>
              </select>
              <select
                aria-label="文件类型"
                value={entryType}
                onChange={(event) => changeView({ entryType: event.target.value })}
              >
                <option value="all">所有类型</option>
                <option value="directory">仅目录</option>
                <option value="file">仅文件</option>
                <option value="link">仅符号链接</option>
                <option value="other">仅其他条目</option>
              </select>
            </>
          )}
          {isFiltered && (
            <button
              type="button"
              onClick={() => {
                changeView(noFilters);
                (filterInput.current ?? refreshButton.current)?.focus();
              }}
            >
              清除文件筛选
            </button>
          )}
          <div key={dir} className="file-list" ref={fileList}>
            <FileRows
              entries={visible}
              limit={rowLimit}
              busy={!!busy}
              showDetails={showDetails}
              visit={visit}
              copyPath={copyPath}
              changeEdit={changeEdit}
              download={download}
            />
            {visible.length > rowLimit && (
              <button
                type="button"
                onClick={(event) => {
                  if (event.detail === 0) focusRow.current = rowLimit;
                  changeView('more');
                }}
              >
                显示更多文件（{rowLimit}/{visible.length}）
              </button>
            )}
            {listingConfirmed && !busy && !error && !entries.length && <p>空目录</p>}
            {listingConfirmed &&
              !busy &&
              !error &&
              isFiltered &&
              entries.length > 0 &&
              !visible.length && <p role="status">没有匹配的文件或目录</p>}
          </div>
        </>
      )}
      {error && <small role="alert">{error}</small>}
      {online && !busy && failedList && (
        <button
          style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={retryLabel}
          onClick={() => perform('正在读取目录…', () => list(failedList.target, failedList.draft))}
        >
          重试读取目录：{retryLabel}
        </button>
      )}
      <footer>
        {online && statusUnavailable && <p role="status">暂时无法确认编辑同步状态。</p>}
        {edits.map((e) => (
          <div key={e.remotePath}>
            <b>{pathLabel(e.remotePath)}</b> · {e.status}{' '}
            <button
              disabled={!!busy}
              onClick={() => {
                const warning = stopEditWarning(
                  pathLabel(e.remotePath),
                  e.status,
                  checkedAt,
                  performance.now(),
                );
                if (warning && !window.confirm(warning)) return;
                void changeEdit('stop', e.remotePath);
              }}
            >
              停止同步
            </button>
            <div>{pathLabel(e.file)}</div>
          </div>
        ))}
        点击「编辑」在本机打开，保存会同步到远端。释放前请等待同步完成。
      </footer>
    </aside>
  );
}
