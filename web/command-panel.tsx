import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  commandLimit,
  commandCwdLimit,
  ToolError,
  type SessionView,
  type Operation,
  type OperationResult,
} from '../src/shared';
import {
  commandPreview,
  elapsedMs,
  executionLabel,
  filterHistory,
  findOutput,
  historyExitCodes,
  type HistoryField,
  historyTime,
  longestFirst,
  mergeSnapshot,
} from './command-history';
import { commandBlocker, rememberDraft, type CommandDraft } from './command-drafts';
import { call } from './rpc';
import { labels } from './status-labels';
import { pendingConnection, readResult } from './snapshot';

function CopyResult({ text, label, feedback }: { text: string; label: string; feedback?: string }) {
  const [status, setStatus] = useState<'pending' | 'done' | 'failed'>();
  async function copy() {
    setStatus('pending');
    try {
      await navigator.clipboard.writeText(text);
      setStatus('done');
    } catch {
      setStatus('failed');
    }
  }
  return (
    <>
      <button type="button" disabled={!text || status === 'pending'} onClick={copy}>
        {!feedback && status === 'done' ? '已复制编号' : '复制' + label}
      </button>
      {status === 'failed' && <span role="status">无法访问剪贴板，请手动选择并复制{label}。</span>}
      {status === 'done' && feedback && <span role="status">{feedback}</span>}
    </>
  );
}

function LoadedOutput({ output, wrap }: { output: string; wrap: boolean }) {
  const region = useRef<HTMLPreElement>(null);
  const highlight = useRef<HTMLElement>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const match = useMemo(() => findOutput(output, query, selected), [output, query, selected]);
  useLayoutEffect(() => {
    const el = region.current;
    const mark = highlight.current;
    if (!el || !mark) return;
    // Scroll only the log, keeping the search field and page in place.
    el.scrollTop = mark.offsetTop - el.clientHeight / 2;
    el.scrollLeft = mark.offsetLeft - el.clientWidth / 2;
  }, [match?.at, query, wrap]);

  const [scrollable, setScrollable] = useState(false);
  useLayoutEffect(() => {
    const el = region.current!;
    const observer = new ResizeObserver(() => setScrollable(el.scrollHeight > el.clientHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, [output, wrap]);

  function jump(end: boolean) {
    const el = region.current;
    if (el) el.scrollTop = end ? el.scrollHeight : 0;
  }

  return (
    <>
      {scrollable && (
        <>
          <button type="button" onClick={() => jump(false)}>
            输出开头
          </button>
          <button type="button" onClick={() => jump(true)}>
            已加载输出末尾
          </button>
        </>
      )}
      {output && (
        <section className="output-search">
          <input
            type="search"
            aria-label="查找已加载输出"
            placeholder="查找已加载输出（区分大小写）"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(0);
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || !match) return;
              event.preventDefault();
              const target = event.shiftKey ? match.previous : match.next;
              if (target >= 0) setSelected(target);
            }}
          />
          {match ? (
            <>
              <button
                type="button"
                disabled={match.previous < 0}
                onClick={() => setSelected(match.previous)}
              >
                上一个匹配
              </button>
              <button
                type="button"
                disabled={match.next < 0}
                onClick={() => setSelected(match.next)}
              >
                下一个匹配
              </button>
            </>
          ) : (
            query && <span role="status">已加载输出中未找到匹配。</span>
          )}
        </section>
      )}
      <pre
        ref={region}
        role="region"
        aria-label="操作输出"
        tabIndex={0}
        className={wrap ? 'wrap-output' : undefined}
      >
        {match ? (
          <>
            {output.slice(0, match.at)}
            <mark ref={highlight}>{query}</mark>
            {output.slice(match.at + query.length)}
          </>
        ) : (
          output || '（暂无输出）'
        )}
      </pre>
    </>
  );
}

function elapsed(operation: Operation) {
  const ms = elapsedMs(operation);
  if (ms === undefined) return '';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} 秒`;
}

export type { CommandDraft } from './command-drafts';
const historyPageSize = 20;
const blankDraft: CommandDraft = { command: '', cwd: '', subshell: false };

export function CommandPanel({
  asset,
  session,
  token,
  busy,
  operations,
  drafts,
  draftKey,
  perform,
  notice,
}: {
  asset: string;
  session?: SessionView;
  token?: string;
  busy: boolean;
  operations: Operation[];
  drafts: Map<string, CommandDraft>;
  draftKey: string;
  perform: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
  notice: (message: string) => void;
}) {
  const [draft, setDraft] = useState(() => drafts.get(draftKey) ?? blankDraft);
  const { command, cwd, subshell } = draft;
  const blocker = commandBlocker(session, Boolean(token), subshell);
  const commandTooLong = command.length > commandLimit;
  const cwdTooLong = cwd.length > commandCwdLimit;
  function updateDraft(update: Partial<CommandDraft>) {
    const next = { ...draft, ...update };
    rememberDraft(drafts, draftKey, next);
    setDraft(next);
  }
  const commandInput = useRef<HTMLTextAreaElement>(null);
  const historyPanel = useRef<HTMLDetailsElement>(null);
  const historySearch = useRef<HTMLInputElement>(null);
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyField, setHistoryField] = useState<HistoryField>('all');
  const [historyStatus, setHistoryStatus] = useState('all');
  const [historyMode, setHistoryMode] = useState('all');
  const [historyDay, setHistoryDay] = useState('');
  const [historySort, setHistorySort] = useState('recent');
  const [historyLimit, setHistoryLimit] = useState(historyPageSize);
  const firstNewRow = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (historyLimit > historyPageSize) firstNewRow.current?.focus();
  }, [historyLimit]);
  const filtering =
    historyField !== 'all' ||
    historyQuery ||
    historyDay ||
    historyStatus !== 'all' ||
    historyMode !== 'all';
  const history = filterHistory(
    operations,
    historyQuery,
    historyStatus,
    historyMode,
    historyDay,
    historyField,
  );
  if (historySort === 'oldest') history.sort((a, b) => a.createdAt - b.createdAt);
  if (historySort === 'duration') history.sort(longestFirst);
  const [result, setResult] = useState<OperationResult>();
  const resultStatus = useRef<HTMLElement>(null);
  const historyOrigin = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const origin = historyOrigin.current;
    historyOrigin.current = null;
    // Disabling the row while reading can move focus to the document body.
    if (origin && (document.activeElement === origin || document.activeElement === document.body)) {
      resultStatus.current?.focus();
    }
  }, [result]);
  const duration = result ? elapsed(result) : '';
  const endTime =
    duration && result?.finishedAt !== undefined
      ? historyTime(result.finishedAt, 'milliseconds')
      : '';
  const [wrapOutput, setWrapOutput] = useState(false);
  const [pollIssue, setPollIssue] = useState<string>();
  useEffect(() => {
    if (result?.status !== 'running' || pollIssue === result.id) return;
    const controller = new AbortController();
    let waiting = false;
    const timer = setInterval(() => {
      if (waiting) return;
      waiting = true;
      void call(
        'operation_wait',
        {
          operationId: result.id,
          waitMs: 0,
          leaseToken: result.leaseToken,
        },
        controller.signal,
      )
        .then((value) => {
          if (controller.signal.aborted) return;
          const next = readResult(value, asset, { id: result.id });
          setResult((r) => {
            if (r?.id !== result.id || r.status !== 'running') return r;
            return mergeSnapshot(r, next);
          });
        })
        .catch(() => {
          if (!controller.signal.aborted) setPollIssue(result.id);
        })
        .finally(() => {
          waiting = false;
        });
    }, 2000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [asset, result?.id, result?.status, result?.leaseToken, pollIssue]);
  const [unconfirmed, setUnconfirmed] = useState<string>();
  const recovered = unconfirmed && operations.find((op) => op.requestId === unconfirmed);
  function openOperation(operation: Operation, origin?: HTMLButtonElement) {
    return perform(async () => {
      const next = readResult(await call('operation_read', { operationId: operation.id }), asset, {
        id: operation.id,
      });
      historyOrigin.current = origin ?? null;
      setResult((current) => (current?.id === next.id ? mergeSnapshot(current, next) : next));
      setPollIssue(undefined);
      if (operation.requestId === unconfirmed) setUnconfirmed(undefined);
    });
  }
  async function run() {
    await perform(async () => {
      const requestId = crypto.randomUUID();
      const uncertain = '无法确认操作结果，请先查看操作历史，不要直接重跑。';
      let response: unknown;
      try {
        response = await call(subshell ? 'subshell_exec' : 'exec', {
          asset,
          command,
          cwd: cwd || undefined,
          leaseToken: token,
          requestId,
          waitMs: 30000,
        });
      } catch (error) {
        if (
          error instanceof ToolError &&
          (error.code === 'SERVICE_UNREACHABLE' || error.code === 'INVALID_RESPONSE')
        ) {
          setUnconfirmed(requestId);
          notice(error.message + uncertain);
          return;
        }
        throw error;
      }
      const pending = pendingConnection(response, asset);
      if (pending) {
        notice(`需要人工完成连接：${labels[pending] ?? pending}`);
        return;
      }
      try {
        setResult(readResult(response, asset, { requestId }));
      } catch {
        setUnconfirmed(requestId);
        notice(uncertain);
      }
    });
  }
  return (
    <>
      <section className="command-panel">
        <div className="section-top">
          <h2>执行命令并返回结果</h2>
          <span>
            {subshell ? '独立子 Shell · 环境修改仅本次有效' : '当前 Shell · 目录和环境持续保留'}
          </span>
        </div>
        <textarea
          ref={commandInput}
          aria-label="命令"
          aria-invalid={commandTooLong}
          aria-describedby={commandTooLong ? 'command-length-error' : undefined}
          value={command}
          onChange={(e) => updateDraft({ command: e.target.value })}
          placeholder="输入前台命令，例如 hostname 或 tail -n 30 /path/to/log"
          rows={3}
        />
        <div className="command-controls">
          <input
            aria-label="工作目录"
            aria-invalid={cwdTooLong}
            aria-describedby={cwdTooLong ? 'cwd-length-error' : undefined}
            value={cwd}
            onChange={(e) => updateDraft({ cwd: e.target.value })}
            placeholder={subshell ? '工作目录（仅本次有效）' : '工作目录（修改后持续保留）'}
          />
          <button
            className="primary"
            disabled={busy || commandTooLong || cwdTooLong || !command.trim() || Boolean(blocker)}
            aria-describedby={blocker ? 'command-blocker' : undefined}
            onClick={run}
          >
            {busy ? '等待结果…' : '执行并获取结果'}
          </button>
        </div>
        {commandTooLong && (
          <p role="status" id="command-length-error">
            命令过长（{command.length} / {commandLimit}），请缩短后执行。草稿未截断。
          </p>
        )}
        {cwdTooLong && (
          <p role="status" id="cwd-length-error">
            工作目录过长（{cwd.length} / {commandCwdLimit}），请缩短后执行。草稿未截断。
          </p>
        )}
        <button
          type="button"
          disabled={busy || (!command && !cwd && !subshell)}
          onClick={() => {
            updateDraft(blankDraft);
            commandInput.current?.focus();
          }}
        >
          清空当前草稿
        </button>
        <details>
          <summary>高级选项</summary>
          <label>
            <input
              type="checkbox"
              checked={subshell}
              onChange={(e) => updateDraft({ subshell: e.target.checked })}
            />
            独立子 Shell
          </label>
        </details>
        {blocker && (
          <p role="status" id="command-blocker">
            {blocker}
          </p>
        )}
        {unconfirmed && (
          <p role="status" key={unconfirmed}>
            请求编号：<span style={{ overflowWrap: 'anywhere' }}>{unconfirmed}</span>{' '}
            <CopyResult text={unconfirmed} label="请求编号" />{' '}
            {recovered ? (
              <button type="button" disabled={busy} onClick={() => openOperation(recovered)}>
                读取未确认操作 {recovered.id}
              </button>
            ) : (
              '请求暂未出现在操作历史中，请勿直接重跑。刷新前可复制请求编号，稍后在“最近操作”中选择“仅请求编号”查找。'
            )}
          </p>
        )}
        {result && (
          <div key={result.id} className="result">
            <div>
              <strong ref={resultStatus} tabIndex={-1}>
                {labels[result.status]}
                {executionLabel(result) && ' · ' + executionLabel(result)}
                {result.exitCode !== null ? ` · 退出码 ${result.exitCode}` : ''}
              </strong>
              <small>{result.id}</small>
              <CopyResult text={result.id} label="操作编号" />
            </div>
            <p className="result-time">
              开始时间（本地）：{historyTime(result.createdAt, 'milliseconds') || '未知'}
              {endTime && ' · 记录结束（本地）：' + endTime}
              {duration && ' · 耗时 ' + duration}
            </p>
            <details className="result-command">
              <summary>查看本次操作的完整命令</summary>
              {result.cwd && (
                <div>
                  工作目录：<span style={{ whiteSpace: 'break-spaces' }}>{result.cwd}</span>
                  <CopyResult text={result.cwd} label="工作目录" feedback="已复制工作目录。" />
                </div>
              )}
              <code>{result.command}</code>
              <CopyResult text={result.command} label="完整命令" feedback="已复制完整命令。" />
            </details>
            <button
              type="button"
              aria-pressed={wrapOutput}
              onClick={() => setWrapOutput(!wrapOutput)}
            >
              输出自动换行
            </button>
            {result.truncated && (
              <p role="status">
                已读取 {result.cursor.toLocaleString('zh-CN')}
                {result.totalBytes !== undefined && result.totalBytes > result.cursor
                  ? ` / ${result.totalBytes.toLocaleString('zh-CN')}`
                  : ''}{' '}
                字节，仍有后续输出未加载。
              </p>
            )}
            <CopyResult
              key={result.cursor}
              text={result.output}
              label="已加载输出"
              feedback="已复制当前已加载的输出。"
            />
            <LoadedOutput output={result.output} wrap={wrapOutput} />
            {result.message && <p>{result.message}</p>}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const panel = historyPanel.current;
                const row = panel?.open
                  ? panel.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
                  : null;
                setResult(undefined);
                (row ?? commandInput.current)?.focus();
              }}
            >
              收起当前结果
            </button>
            {pollIssue === result.id && (
              <p role="status">
                暂时无法获取最新状态。显示的是上一次确认的结果，请刷新操作结果，无需重新执行。
              </p>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                perform(async () => {
                  const next = readResult(
                    await call('operation_read', { operationId: result.id }),
                    asset,
                    { id: result.id },
                  );
                  setResult((current) =>
                    current?.id === next.id ? mergeSnapshot(current, next) : current,
                  );
                  setPollIssue(undefined);
                })
              }
            >
              刷新操作结果
            </button>
            {result.truncated && (
              <button
                disabled={busy}
                onClick={() =>
                  perform(async () => {
                    const next = readResult(
                      await call('operation_read', {
                        operationId: result.id,
                        cursor: result.cursor,
                      }),
                      asset,
                      { id: result.id },
                    );
                    // Cursors count raw bytes; cleaned output can be empty even after advancing.
                    if (
                      next.cursor < result.cursor ||
                      (next.cursor === result.cursor && (next.output !== '' || next.truncated))
                    ) {
                      throw new Error(
                        '输出分页异常，已保留当前内容。请重试读取，无需重新执行命令。',
                      );
                    }
                    setResult((current) =>
                      current?.id === result.id && current.cursor === result.cursor
                        ? mergeSnapshot(current, { ...next, output: current.output + next.output })
                        : current,
                    );
                  })
                }
              >
                读取后续输出
              </button>
            )}
            {result.outputDropped && (
              <p className="notice">本次输出超过 64 MiB 保存上限，后续内容未保存。</p>
            )}
          </div>
        )}
      </section>
      <details ref={historyPanel} className="history">
        <summary>最近操作 ({operations.length})</summary>
        {operations.length > 0 && (
          <>
            <select
              aria-label="最近操作搜索范围"
              value={historyField}
              onChange={(e) => {
                setHistoryLimit(historyPageSize);
                setHistoryField(e.target.value as HistoryField);
              }}
            >
              <option value="all">全部字段</option>
              <option value="command">仅命令</option>
              <option value="cwd">仅工作目录</option>
              <option value="id">仅操作编号</option>
              <option value="requestId">仅请求编号（精确匹配）</option>
            </select>
            <input
              type="search"
              ref={historySearch}
              aria-label="筛选最近操作"
              placeholder={
                historyField === 'all'
                  ? '命令、工作目录、操作编号或完整请求编号'
                  : historyField === 'requestId'
                    ? '粘贴完整请求编号（区分大小写）'
                    : '输入关键词'
              }
              value={historyQuery}
              onChange={(event) => {
                setHistoryLimit(historyPageSize);
                setHistoryQuery(event.target.value);
              }}
            />
          </>
        )}
        {operations.length > 0 && (
          <select
            aria-label="操作状态"
            value={historyStatus}
            onChange={(e) => {
              setHistoryLimit(historyPageSize);
              setHistoryStatus(e.target.value);
            }}
          >
            <option value="all">全部结果</option>
            <option value="running">执行中</option>
            <option value="completed">已完成</option>
            <option value="nonzero">非零退出码</option>
            <option value="dropped">部分输出未保存</option>
            <option value="interrupted">已中断</option>
            <option value="unknown">结果未知</option>
            {historyExitCodes(operations, historyStatus).map((code) => (
              <option key={code} value={`exit:${code}`}>
                退出码 {code}
              </option>
            ))}
          </select>
        )}
        {operations.length > 0 && (
          <select
            aria-label="执行环境"
            value={historyMode}
            onChange={(e) => {
              setHistoryLimit(historyPageSize);
              setHistoryMode(e.target.value);
            }}
          >
            <option value="all">全部执行环境</option>
            <option value="session">当前 Shell</option>
            <option value="subshell">独立子 Shell</option>
            <option value="unspecified">未记录执行环境</option>
          </select>
        )}
        {operations.length > 0 && (
          <label>
            开始日期（本地时间）
            <input
              type="date"
              value={historyDay}
              onChange={(e) => {
                setHistoryLimit(historyPageSize);
                setHistoryDay(e.target.value);
              }}
            />
          </label>
        )}
        {operations.length > 0 && (
          <select
            aria-label="操作排序"
            value={historySort}
            onChange={(e) => {
              setHistoryLimit(historyPageSize);
              setHistorySort(e.target.value);
            }}
          >
            <option value="recent">最近操作优先</option>
            <option value="oldest">最早开始优先</option>
            <option value="duration">耗时最长优先（无耗时置后）</option>
          </select>
        )}
        {operations.length > 0 && filtering && (
          <p>
            匹配 {history.length} / {operations.length} 条{' '}
            <button
              type="button"
              onClick={() => {
                setHistoryQuery('');
                setHistoryField('all');
                setHistoryStatus('all');
                setHistoryMode('all');
                setHistoryDay('');
                setHistoryLimit(historyPageSize);
                historySearch.current?.focus();
              }}
            >
              清除操作筛选
            </button>
          </p>
        )}
        {!history.length && (
          <p>{operations.length ? '没有匹配的操作。' : '这个连接还没有执行记录。'}</p>
        )}
        {history.slice(0, historyLimit).map((o, index) => (
          <button
            key={o.id}
            ref={index === historyLimit - historyPageSize ? firstNewRow : undefined}
            aria-pressed={result?.id === o.id}
            disabled={busy}
            onClick={(event) => openOperation(o, event.currentTarget)}
          >
            <span>
              {o.asset}
              {executionLabel(o) && (
                <small>
                  <br />
                  {executionLabel(o)}
                </small>
              )}
            </span>
            <code>
              <span className="history-command">
                {commandPreview(
                  o.command,
                  historyField === 'all' || historyField === 'command' ? historyQuery : '',
                )}
              </span>
              {o.cwd && (
                <small title={o.cwd}>
                  <br />
                  工作目录：{o.cwd}
                </small>
              )}
            </code>
            <span>
              {labels[o.status]}
              {o.exitCode !== null ? ` (${o.exitCode})` : ''}
              {elapsed(o) && ' · ' + elapsed(o)}
              {o.outputDropped && ' · 部分输出未保存'}
            </span>
            <small className="history-id">
              {historyTime(o.createdAt) || '开始时间未知'} · 操作编号：<span>{o.id}</span>
              {o.requestId &&
                (historyField === 'requestId' ||
                  (historyField === 'all' && historyQuery === o.requestId)) && (
                  <>
                    {' '}
                    · 请求编号：<span>{o.requestId}</span>
                  </>
                )}
            </small>
          </button>
        ))}
        {history.length > historyLimit && (
          <p>
            <button
              type="button"
              onClick={() => setHistoryLimit((limit) => limit + historyPageSize)}
            >
              显示更多操作
            </button>{' '}
            · 已显示 {historyLimit} / {history.length}
          </p>
        )}
      </details>
    </>
  );
}
