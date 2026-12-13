import { dequal } from 'dequal/lite';
import { isImeKey } from './keyboard';
import { onVisibleResume } from './resume';
import { initialFilters, inventoryOrder, selectInventory } from './asset-filter';
import { batchReport, batchSelection, retainEnabled } from './batch-selection';
import { FilePanel } from './file-panel';
import { AssetCards, ConnectionSwitch } from './asset-card';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import './style.css';
import { ConfigEditor } from './config-editor';
import {
  acceptsTerminalText,
  batchActive,
  assetOf,
  emptySessionGroup,
  groupSessions,
  terminalVisible,
} from '../src/shared';
import { call, localRequest, leaseAction, takeover } from './rpc';
import { WebTerminal } from './web-terminal';
import { PortalDialog, portalTargetKey } from './portal-dialog';
import { CommandPanel, type CommandDraft } from './command-panel';
import { accountLabel, labels } from './status-labels';
import type { Batch, Config, PortalState } from '../src/shared';
import {
  parseSnapshot,
  readImportChoices,
  reconcileWorkspace,
  type ImportChoice,
} from './snapshot';
const portalLabels: Record<PortalState['status'], string> = {
  logged_out: '门户未登录',
  awaiting_code: '门户待验证码',
  logged_in: '门户已登录',
  expired: '门户已过期',
};
const stateStreamLabels = {
  connecting: '正在连接',
  online: '在线',
  reconnecting: '重连中',
  disconnected: '已断开',
};
const terminalFontKey = 'aiterm:terminalFont';
const terminalFontSizes = [11, 13, 15, 17, 19];
const defaultTerminalFont = 13;

function BatchReport({ batch }: { batch: Batch }) {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState('');
  const { rows, counts, summary } = useMemo(() => batchReport(batch), [batch]);
  const filter = counts.has(category) ? category : '';
  const visible = open ? rows(filter) : [];
  return (
    <details className="history" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        上次批量登录：{labels[batch.status]} · {summary}
      </summary>
      {open && counts.size > 1 && (
        <label>
          筛选结果{' '}
          <select
            aria-label="筛选批量登录结果"
            value={filter}
            onChange={(event) => setCategory(event.target.value)}
          >
            <option value="">全部（{batch.assets.length}）</option>
            {Array.from(counts, ([label, count]) => (
              <option key={label} value={label}>
                {label}（{count}）
              </option>
            ))}
          </select>
        </label>
      )}
      {visible.map((r) => (
        <p key={r.asset}>
          {r.asset} · {r.outcome}
        </p>
      ))}
    </details>
  );
}
const BatchHistory = memo(BatchReport, dequal);

function skipAssetShortcut(event: KeyboardEvent) {
  return event.altKey || event.ctrlKey || event.metaKey || isImeKey(event);
}

const assetSortKey = 'aiterm:assetSort';
const favoritesKey = 'aiterm:favorites';
const noFavorites = new Set<string>();

// Stable handlers must observe the committed rows, never a pending render.
function useDisplayed<T>(value: T) {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  }, [value]);
  return ref;
}

function readPreference<T>(key: string, parse: (value: string | null) => T, fallback: T) {
  try {
    return parse(localStorage.getItem(key));
  } catch {
    return fallback;
  }
}

function writePreference(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function readFavorites(fallback: string[] = []) {
  return readPreference(
    favoritesKey,
    (value) => {
      const saved: unknown = JSON.parse(value ?? '[]');
      return Array.isArray(saved)
        ? saved.filter((entry): entry is string => typeof entry === 'string')
        : [];
    },
    fallback,
  );
}

const filterToggles = [
  ['favoriteOnly', '只看收藏'],
  ['connectedOnly', '已连接'],
  ['runningOnly', '执行中'],
  ['occupiedOnly', '占用中'],
] as const;

// A new or restored SSH can be below the fold. Only scroll this grid when the selected
// card mounts or changes, not on every snapshot while someone browses other sessions.
function revealConnection(card: HTMLButtonElement | null) {
  const grid = card?.parentElement;
  if (!card || !grid) return;
  const top = grid.getBoundingClientRect().top + grid.clientTop;
  const bounds = card.getBoundingClientRect();
  if (bounds.top < top) grid.scrollTop += bounds.top - top;
  else if (bounds.bottom > top + grid.clientHeight)
    grid.scrollTop += bounds.bottom - top - grid.clientHeight;
}

type Modal =
  | { kind: 'portal' }
  | { kind: 'config'; initial: Config; revision: string; index?: number | 'new' }
  | { kind: 'import'; choices: ImportChoice[]; index: number; failure?: string };

function useWorkspaceState() {
  const [state, setState] = useReducer(reconcileWorkspace, undefined);
  const streamVersion = useRef(0);
  const refresh = useCallback(async () => {
    const before = streamVersion.current;
    const { response, kind } = await localRequest('/api/state');
    const next = kind === 'ok' ? parseSnapshot(await response.json()) : undefined;
    if (!next) throw new Error('invalid snapshot');
    // Config hashes can repeat and do not cover sessions or operation history.
    if (streamVersion.current === before) setState(next);
  }, []);
  const [stateStream, setStateStream] = useState<keyof typeof stateStreamLabels>('connecting');
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  useEffect(() => {
    const events = new EventSource('/api/events');
    const initialTimeout = window.setTimeout(() => setStateStream('reconnecting'), 8000);
    events.onmessage = (event) => {
      try {
        const next = parseSnapshot(JSON.parse(event.data));
        if (!next) throw new Error('invalid snapshot');
        clearTimeout(initialTimeout);
        streamVersion.current++;
        setState(next);
        setStateStream('online');
      } catch {
        setStateStream('reconnecting');
      }
    };
    events.onerror = () => {
      clearTimeout(initialTimeout);
      setStateStream(events.readyState === EventSource.CLOSED ? 'disconnected' : 'reconnecting');
    };
    return () => {
      clearTimeout(initialTimeout);
      events.onmessage = events.onerror = null;
      events.close();
    };
  }, [connectionAttempt]);
  function reconnectStateStream() {
    setStateStream('connecting');
    setConnectionAttempt((attempt) => attempt + 1);
  }
  const retry = (stateStream === 'reconnecting' || stateStream === 'disconnected') && (
    <button type="button" onClick={reconnectStateStream}>
      重新连接
    </button>
  );
  return { state, stateStream, retry, refresh };
}

function App() {
  const { state, stateStream, retry, refresh } = useWorkspaceState();
  const [selection, setSelection] = useState(() => ({
    asset: new URLSearchParams(location.search).get('asset') ?? '',
  }));
  const { asset } = selection;
  const setAsset = useCallback((next: string) => {
    setSelection({ asset: next });
  }, []);
  function followIfStillSelected(next: string) {
    // Identity distinguishes leaving and returning to the same connection during a request.
    setSelection((current) => (current === selection ? { asset: next } : current));
  }
  const [filters, setFilters] = useState(initialFilters);
  const { query, bastionFilter, assetAvailability } = filters;
  const updateFilters = useCallback((change: Partial<typeof initialFilters>) => {
    setFilters((current) => ({ ...current, ...change }));
  }, []);
  function clearAssetFilters() {
    setFilters(initialFilters);
  }
  const [sortAssets, setSortAssets] = useState(() =>
    readPreference(assetSortKey, (value) => value === 'name', false),
  );
  function toggleAssetSort() {
    setSortAssets(!sortAssets);
    writePreference(assetSortKey, sortAssets ? null : 'name');
  }
  const [favorites, setFavorites] = useState<string[]>(readFavorites);
  const displayedFavorites = useDisplayed(favorites);
  const favoriteNames = useMemo(() => new Set(favorites), [favorites]);
  const localOnly = useRef(false);
  useEffect(() => {
    function syncFavorites(event: StorageEvent) {
      if (!localOnly.current && (event.key === favoritesKey || event.key === null))
        setFavorites(readFavorites());
    }
    window.addEventListener('storage', syncFavorites);
    return () => window.removeEventListener('storage', syncFavorites);
  }, []);
  const toggleFavorite = useCallback(
    (name: string, marked: boolean) => {
      // Merge pending cross-tab edits, but toggle what the user actually saw.
      const local = displayedFavorites.current;
      const saved = localOnly.current ? local : readFavorites(local);
      const next = marked
        ? saved.filter((entry) => entry !== name)
        : [...new Set([...saved, name])];
      setFavorites(next);
      if (!localOnly.current && !writePreference(favoritesKey, JSON.stringify(next)))
        localOnly.current = true;
    },
    [displayedFavorites],
  );
  const [selected, setSelected] = useState<string[]>([]);
  const checkAsset = useCallback((name: string, checked: boolean) => {
    setSelected((current) =>
      checked ? [...current, name] : current.filter((item) => item !== name),
    );
  }, []);
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [terminalOnline, setTerminalOnline] = useState(false);
  const [terminalFont, setTerminalFont] = useState(() =>
    readPreference(
      terminalFontKey,
      (value) => terminalFontSizes.find((size) => String(size) === value) ?? defaultTerminalFont,
      defaultTerminalFont,
    ),
  );
  function changeTerminalFont(size: number) {
    setTerminalFont(size);
    writePreference(terminalFontKey, String(size));
  }
  const [modal, setModal] = useState<Modal>();
  const dismissEditor = useRef<() => void>(null);
  function requestClose() {
    if (modal?.kind === 'config') dismissEditor.current?.();
    else setModal(undefined);
  }
  const [busy, setBusy] = useState(false);
  const importLauncher = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const showDialog = useCallback(
    (dialog: HTMLDialogElement | null) => {
      if (!dialog) return;
      // Discovery temporarily disables the import opener. Restore only lost focus.
      if (modal?.kind === 'import' && document.activeElement === document.body)
        importLauncher.current?.focus();
      dialog.showModal();
      return () => dialog.close();
    },
    [modal?.kind],
  );
  useLayoutEffect(() => {
    // Disabling the submit button can leave Escape and Tab outside the dialog.
    if (!busy && document.activeElement === document.body) panel.current?.focus();
  }, [busy]);
  const requestPending = useRef(false);
  const batchRef = useRef('');
  const commandDrafts = useRef(new Map<string, CommandDraft>());
  const searchInput = useRef<HTMLInputElement>(null);
  const assetList = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (
        modal ||
        event.defaultPrevented ||
        event.repeat ||
        event.key !== '/' ||
        skipAssetShortcut(event)
      )
        return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.closest('input, textarea, select, .xterm'))
      )
        return;
      if (!searchInput.current) return;
      event.preventDefault();
      searchInput.current.focus();
    }
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, [modal?.kind]);
  const navigateAssets = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement | HTMLButtonElement>) => {
      if (event.defaultPrevented || event.shiftKey || skipAssetShortcut(event.nativeEvent)) return;
      const fromSearch = event.currentTarget === searchInput.current;
      if (event.key === 'Escape') {
        if (fromSearch && !event.currentTarget.value) return;
        event.preventDefault();
        if (fromSearch) updateFilters({ query: '' });
        else searchInput.current?.focus();
        return;
      }
      let key = event.key;
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        const list = assetList.current;
        if (fromSearch || !list || getComputedStyle(list).display !== 'flex') return;
        key = key === 'ArrowLeft' ? 'ArrowUp' : 'ArrowDown';
      }
      const paging = key === 'PageDown' || key === 'PageUp';
      if (
        key !== 'ArrowDown' &&
        key !== 'ArrowUp' &&
        (fromSearch || (!paging && key !== 'Home' && key !== 'End'))
      )
        return;
      // Follow the rendered order. Arrow keys need only the adjacent card, not the whole list.
      const list = assetList.current;
      if (!list) return;
      const previous = key === 'ArrowUp' || key === 'PageUp';
      const adjacent = (card: Element) =>
        previous ? card.previousElementSibling : card.nextElementSibling;
      const body = (card: Element) => card.querySelector<HTMLButtonElement>('.asset-body');
      let card: Element | null;
      if (fromSearch || key === 'Home' || key === 'End') {
        card = key === 'End' || previous ? list.lastElementChild : list.firstElementChild;
      } else {
        const current = event.currentTarget.closest('.asset');
        if (!current) return;
        card = adjacent(current) ?? current;
        if (paging && card !== current) {
          // Cards vary in height and the narrow layout scrolls horizontally.
          const horizontal = getComputedStyle(list).display === 'flex';
          const span = horizontal ? list.clientWidth : window.innerHeight;
          const axis = horizontal ? 'left' : 'top';
          const origin = event.currentTarget.getBoundingClientRect()[axis];
          for (let next = adjacent(card); next; next = adjacent(next)) {
            const target = body(next);
            if (!target || Math.abs(target.getBoundingClientRect()[axis] - origin) >= span) break;
            card = next;
          }
        }
      }
      const target = card && body(card);
      if (!target) return;
      event.preventDefault();
      target.focus();
    },
    [updateFilters],
  );
  const activeBatch = state?.batches.find(batchActive);
  function controlBatch(action: 'retry' | 'skip' | 'cancel') {
    if (!activeBatch) return;
    const { id, index } = activeBatch;
    return perform(() => call('batch_action', { id, action, expectedIndex: index }));
  }
  const config = state?.config;
  const displayed = useDisplayed(state);
  const leaseSeconds = config?.leaseSeconds ?? 300;
  const assets = config?.assets;
  const assetName = assetOf(asset);
  const configAsset = useMemo(() => assets?.find((a) => a.name === assetName), [assets, assetName]);
  useEffect(() => {
    const fallback = assets?.[0]?.name ?? '';
    if (assets && !configAsset && asset !== fallback) setAsset(fallback);
  }, [assets, asset, configAsset]);
  useEffect(() => {
    if (assets) setSelected((names) => retainEnabled(names, assets));
  }, [assets]);
  useEffect(() => {
    if (!activeBatch) return;
    const key = `${activeBatch.id}:${activeBatch.index}`;
    const current = activeBatch.assets[activeBatch.index];
    if (key !== batchRef.current && current) {
      batchRef.current = key;
      setAsset(current);
    }
  }, [activeBatch]);
  useEffect(() => {
    if (!Object.keys(tokens).length) return;
    const renew = () => {
      for (const [name, token] of Object.entries(tokens))
        void leaseAction('renew', name, token, forgetToken).catch(() => {});
    };
    const timer = setInterval(renew, Math.min(15000, (leaseSeconds * 1000) / 3));
    const stopResume = onVisibleResume(renew);
    return () => {
      clearInterval(timer);
      stopResume();
    };
  }, [tokens, leaseSeconds]);
  useEffect(() => {
    if (!state || (asset && !configAsset)) return;
    const url = new URL(location.href);
    if (asset) url.searchParams.set('asset', asset);
    else url.searchParams.delete('asset');
    if (url.href === location.href) return;
    try {
      history.replaceState(history.state, '', url);
    } catch {
      // Browsers may throttle history writes. Keep the workspace and retry on the next snapshot.
    }
  }, [asset, state, configAsset]);
  const groups = useMemo(() => groupSessions(state?.sessions ?? []), [state?.sessions]);
  const {
    rows: connections,
    stats: { usedSlots, runningCount },
  } = groups.get(assetName) ?? emptySessionGroup();
  const current = connections.find((s) => s.asset === asset);
  const assetEnabled = Boolean(configAsset && configAsset.enabled !== false);
  const availability = useMemo(() => {
    if (assets?.length && assets.every((a) => a.enabled !== false)) return 'all';
    return assets?.some((a) => a.enabled !== false) ? 'partial' : 'none';
  }, [assets]);
  const bastions = config?.bastions;
  const portalId = configAsset?.bastion ?? bastions?.[0]?.id;
  const portalBastion = useMemo(
    () => bastions?.find((b) => b.id === portalId),
    [bastions, portalId],
  );
  const showRoutes = Boolean(bastionFilter) || (bastions?.length ?? 0) > 1;
  const routes = useMemo(() => {
    if (!bastions || !showRoutes) return;
    return new Map(
      bastions.map(({ id, name }) => [id, name && name !== id ? `${name}（${id}）` : id]),
    );
  }, [bastions, showRoutes]);
  const draftKey = JSON.stringify([
    asset,
    configAsset?.ip,
    configAsset?.username,
    portalBastion?.id,
    portalBastion?.host,
    portalBastion?.portalUrl,
  ]);
  const portal = portalBastion ? state?.portal?.[portalBastion.id] : undefined;
  const token = Object.hasOwn(tokens, asset) ? tokens[asset] : undefined;
  const perform = useCallback(
    async <T,>(
      fn: () => Promise<T>,
      errors: ((message: string) => void) | 'propagate' = setNotice,
    ) => {
      if (requestPending.current) return;
      requestPending.current = true;
      setBusy(true);
      if (errors !== 'propagate') setNotice('');
      try {
        return await fn();
      } catch (error) {
        if (errors === 'propagate') throw error;
        errors(error instanceof Error ? error.message : '操作未完成。请先检查当前状态。');
      } finally {
        requestPending.current = false;
        setBusy(false);
      }
    },
    [],
  );
  const openConfig = useCallback(
    (index?: number | 'new') => {
      if (!displayed.current) return;
      const { config, configRevision } = displayed.current;
      setModal({ kind: 'config', initial: config, revision: configRevision, index });
    },
    [displayed],
  );
  const saveAndRefresh = useCallback(
    async (config: Config, expectedRevision: string) => {
      await call('config_save', { config, expectedRevision });
      try {
        await refresh();
        return true;
      } catch {
        setNotice('配置已保存，但界面未能刷新。请重新连接后核对，无需再次保存。');
        return false;
      }
    },
    [refresh],
  );
  const setEnabled = useCallback(
    (enabled: boolean, name?: string) => {
      if (!displayed.current) return;
      const { config, configRevision } = displayed.current;
      const assets = config.assets.map((a) =>
        name === undefined || a.name === name ? { ...a, enabled } : a,
      );
      return perform(() => saveAndRefresh({ ...config, assets }, configRevision));
    },
    [displayed, perform, saveAndRefresh],
  );
  function sessionAction(action: string, extra = {}) {
    return perform(() => call(action, { asset, ...extra }));
  }
  function forgetToken(name: string, expected: string) {
    setTokens((tokens) => {
      if (tokens[name] !== expected) return tokens;
      const next = { ...tokens };
      delete next[name];
      return next;
    });
  }
  function inputAction(action: 'release' | 'confirm' | 'interrupt') {
    return perform(() => leaseAction(action, asset, token, forgetToken));
  }
  const order = useMemo(() => inventoryOrder(assets ?? [], sortAssets), [assets, sortAssets]);
  const requiredFavorites = filters.favoriteOnly ? favoriteNames : noFavorites;
  const { visibleAssets, enabledNames } = useMemo(
    () => selectInventory(order, groups, filters, requiredFavorites),
    [order, groups, filters, requiredFavorites],
  );
  const { checked, visibleSelection, hiddenSelection } = useMemo(
    () => batchSelection(enabledNames, selected),
    [enabledNames, selected],
  );
  const recent = useMemo(
    () => state?.operations.filter((o) => o.asset === asset) ?? [],
    [state?.operations, asset],
  );
  if (!state)
    return (
      <main className="loading">
        <p role="status">{retry ? '无法连接本机会话后台。' : '正在连接本机会话后台…'}</p>
        {retry}
      </main>
    );
  const report = state.batches.filter((b) => !batchActive(b)).at(-1);
  const limit = state.config.maxSshConnections;
  const occupiedByOther = Boolean(current?.lease && !token);
  const canTakeOver = !current?.lease && terminalVisible(current?.status);
  const acceptsText = acceptsTerminalText(current?.status);
  function terminalStatus() {
    if (!asset) return '请选择资产';
    if (!terminalOnline) return '终端重连中…';
    const status = labels[current?.status ?? 'disconnected'];
    if (token) return acceptsText ? '你已获得输入权' : status + '，暂不可输入';
    if (current?.lease) return `只读监控 · ${current.lease.owner} 占用中`;
    if (!assetEnabled) return '只读监控 · 资产已停用';
    return acceptsText ? '只读监控 · 接管后可输入' : `只读监控 · ${status}`;
  }
  function addConnection() {
    if (!configAsset) return;
    if (portal?.status !== 'logged_in') {
      setModal({ kind: 'portal' });
      return;
    }
    const key =
      connections.length === 1 && connections[0].status === 'disconnected'
        ? configAsset.name
        : configAsset.name + '~' + crypto.randomUUID().slice(0, 8);
    void perform(async () => {
      await call('connect', { asset: key });
      followIfStillSelected(key);
    });
  }
  const filtering = Boolean(
    query.trim() ||
    bastionFilter ||
    assetAvailability !== 'all' ||
    filterToggles.some(([key]) => filters[key]),
  );
  const last = recent[0];
  const latest = last && (recent.find((o) => o.steps?.includes(last.id)) ?? last);
  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="brand-icon">›_</span>
          <strong>bastion bridge</strong>
        </div>
        <div className="header-actions">
          <span className="connection-status" role="status">
            <span className={`dot ${stateStream === 'online' ? 'on' : ''}`} />
            {stateStreamLabels[stateStream]}
          </span>
          {retry}
          {portalBastion && (
            <button
              type="button"
              className={`portal-status ${portal?.status ?? 'logged_out'}`}
              onClick={() => setModal({ kind: 'portal' })}
              title={portal?.message ?? `${portalBastion.name} 门户会话`}
            >
              <span className={`dot ${portal?.status === 'logged_in' ? 'on' : ''}`} />
              <span className="portal-label">{portalLabels[portal?.status ?? 'logged_out']}</span>
            </button>
          )}
          <ConnectionSwitch
            enabled={availability === 'all'}
            partial={availability === 'partial'}
            disabled={busy || !state.config.assets.length}
            setEnabled={setEnabled}
          />
          <button onClick={() => openConfig()}>系统配置</button>
        </div>
      </header>
      {notice && (
        <div className="notice" role="alert">
          {notice}
          <button onClick={() => setNotice('')}>关闭</button>
        </div>
      )}
      <div className="workspace">
        <aside>
          <div className="section-top">
            <h2>
              资产会话{' '}
              <span className="asset-count" aria-live="polite" aria-atomic="true">
                {filtering && visibleAssets.length + '/'}
                {state.config.assets.length}
              </span>
            </h2>
            <button onClick={() => openConfig('new')}>添加资产</button>
          </div>
          <div className="asset-search">
            <input
              type="search"
              value={query}
              ref={searchInput}
              aria-label="搜索资产"
              aria-keyshortcuts="/"
              title="按 / 聚焦搜索，↑↓ 移到匹配项，横排卡片也可用 ←→，PgUp/PgDn 翻页，按 Enter 切换资产，Esc 返回搜索或清空"
              onKeyDown={navigateAssets}
              placeholder="名称、连接名、IP、账号或用途"
              onChange={(e) => updateFilters({ query: e.target.value })}
            />
            {filterToggles.map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filters[key]}
                onClick={() => setFilters((current) => ({ ...current, [key]: !current[key] }))}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="select-tools">
            {routes && (
              <select
                aria-label="按堡垒机筛选资产"
                value={bastionFilter}
                onChange={(event) => updateFilters({ bastionFilter: event.target.value })}
              >
                <option value="">全部堡垒机</option>
                {bastionFilter && !routes.has(bastionFilter) && (
                  <option disabled value={bastionFilter}>
                    已移除：{bastionFilter}
                  </option>
                )}
                {Array.from(routes, ([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            )}
            <select
              aria-label="资产启用状态"
              value={assetAvailability}
              onChange={(event) => updateFilters({ assetAvailability: event.target.value })}
            >
              <option value="all">全部状态</option>
              <option value="enabled">已启用</option>
              <option value="disabled">已停用</option>
            </select>
            <button type="button" aria-pressed={sortAssets} onClick={toggleAssetSort}>
              按名称排序
            </button>
            <button
              disabled={!enabledNames.length}
              onClick={() => {
                setSelected(
                  visibleSelection.length === enabledNames.length
                    ? hiddenSelection
                    : [...hiddenSelection, ...enabledNames],
                );
              }}
            >
              {visibleSelection.length && visibleSelection.length === enabledNames.length
                ? '清空'
                : '全选'}
              {filtering ? '匹配项' : ''}
            </button>
            <button
              className="primary"
              disabled={busy || !visibleSelection.length || Boolean(activeBatch)}
              onClick={() => perform(() => call('batch_start', { assets: visibleSelection }))}
            >
              串行登录 ({visibleSelection.length})
            </button>
            {filtering && (
              <button
                type="button"
                onClick={() => {
                  clearAssetFilters();
                  searchInput.current?.focus();
                }}
              >
                清除筛选
              </button>
            )}
          </div>
          {filtering &&
            configAsset &&
            !visibleAssets.some(({ a }) => a.name === configAsset.name) && (
              <button
                type="button"
                onClick={() => {
                  // Mount the hidden row before focusing it, without activating its default session.
                  flushSync(clearAssetFilters);
                  assetList.current
                    ?.querySelector<HTMLButtonElement>('.asset-body[aria-current="true"]')
                    ?.focus();
                }}
              >
                显示当前资产
              </button>
            )}
          {selected.length > 0 && (
            <button type="button" onClick={() => setSelected([])}>
              取消全部勾选 ({selected.length})
            </button>
          )}
          {filtering && hiddenSelection.length > 0 && (
            <div className="asset-empty">
              <div role="status">
                另有 {hiddenSelection.length} 个已选资产被筛选隐藏，不会加入本批。
              </div>
              <details>
                <summary>查看隐藏的已选资产</summary>
                <ul aria-label="隐藏的已选资产">
                  {hiddenSelection.map((name) => (
                    <li key={name}>{name}</li>
                  ))}
                </ul>
              </details>
              {visibleSelection.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setSelected(visibleSelection);
                    searchInput.current?.focus();
                  }}
                >
                  取消隐藏项勾选 ({hiddenSelection.length})
                </button>
              )}
            </div>
          )}
          {!state.config.assets.length && (
            <p className="asset-empty">还没有资产。点击「添加资产」配置第一个连接。</p>
          )}
          {state.config.assets.length > 0 && filtering && !visibleAssets.length && (
            <p className="asset-empty">没有匹配的资产。</p>
          )}
          <div className="assets" ref={assetList}>
            <AssetCards
              rows={visibleAssets}
              routes={routes}
              active={assetName}
              limit={limit}
              checked={checked}
              favorites={favoriteNames}
              busy={busy}
              onCheck={checkAsset}
              setAsset={setAsset}
              navigateAssets={navigateAssets}
              setEnabled={setEnabled}
              toggleFavorite={toggleFavorite}
              openConfig={openConfig}
            />
          </div>
        </aside>
        <main>
          <div className="session-heading">
            <div>
              <div className="eyebrow">当前会话</div>
              <h1>{asset || '请选择资产'}</h1>
              <p>
                {configAsset?.ip} <span> / </span>
                {configAsset && accountLabel(current, configAsset.username)}
              </p>
              {routes && configAsset && (
                <p className="asset-route">
                  堡垒机：{routes.get(configAsset.bastion) ?? configAsset.bastion}
                </p>
              )}
            </div>
            <span className={`badge ${current?.status}`}>
              {labels[current?.status ?? 'disconnected']}
            </span>
          </div>
          {configAsset && (
            <section className="connections" aria-label="SSH 连接">
              <div className="section-top">
                <h2>
                  SSH 连接 · {usedSlots}/{limit} <span> · {runningCount} 执行中</span>
                </h2>
                <button
                  onClick={addConnection}
                  disabled={busy || !assetEnabled || usedSlots >= limit}
                  title={
                    usedSlots >= limit
                      ? '已达上限，请关闭空闲连接或修改系统配置'
                      : '使用门户会话建立独立 SSH'
                  }
                >
                  ＋ 新建 SSH
                </button>
              </div>
              {asset !== configAsset.name &&
                connections.some((row) => row.asset === configAsset.name) && (
                  <button type="button" onClick={() => setAsset(configAsset.name)}>
                    返回默认连接
                  </button>
                )}
              <div className="connection-list">
                {connections.map((row) => (
                  <button
                    key={row.asset}
                    ref={asset === row.asset ? revealConnection : undefined}
                    aria-pressed={asset === row.asset}
                    onClick={() => setAsset(row.asset)}
                    title={row.asset}
                  >
                    <strong>
                      {row.asset === configAsset.name ? '默认连接' : row.asset.split('~')[1]} ·{' '}
                      {labels[row.status]}
                    </strong>
                    {row.connected && row.connectedUsername && (
                      <span title={row.connectedUsername}>账号：{row.connectedUsername}</span>
                    )}
                    <span>
                      {[row.lease?.owner, row.lease?.purpose].filter(Boolean).join(' · ') ||
                        (row.connected ? '空闲' : '未占用')}
                    </span>
                    {row.command && <code title={row.command}>{row.command}</code>}
                  </button>
                ))}
              </div>
            </section>
          )}
          {activeBatch && (
            <div className="batch-box">
              <div>
                <strong>
                  串行登录 · {activeBatch.index + 1} / {activeBatch.assets.length}
                </strong>
                <span>
                  {labels[activeBatch.status]} · {activeBatch.assets[activeBatch.index]}
                </span>
              </div>
              <div>
                {activeBatch.status === 'paused' && (
                  <button disabled={busy} onClick={() => controlBatch('retry')}>
                    继续 / 重试
                  </button>
                )}
                <button disabled={busy} onClick={() => controlBatch('skip')}>
                  跳过
                </button>
                <button disabled={busy} onClick={() => controlBatch('cancel')}>
                  取消整批
                </button>
              </div>
            </div>
          )}
          {configAsset && !assetEnabled && (
            <p className="session-message">
              此资产已停用。要建立新连接，请先在侧栏打开它的连接开关。
            </p>
          )}
          {current?.message && <p className="session-message">{current.message}</p>}
          {current?.status === 'needs_host_verification' && (
            <div className="challenge host-key">
              <strong>核实 SSH 主机指纹</strong>
              <code>{current.fingerprint}</code>
              <button
                disabled={busy}
                onClick={() => sessionAction('verify_host', { fingerprint: current.fingerprint })}
              >
                确认此指纹并连接
              </button>
            </div>
          )}
          <div className="toolbar">
            <div>
              <button
                className="primary"
                disabled={busy || !assetEnabled}
                onClick={() =>
                  portal?.status !== 'logged_in' &&
                  (!current || current.status === 'disconnected' || current.status === 'error')
                    ? setModal({ kind: 'portal' })
                    : sessionAction('connect')
                }
              >
                {current?.status === 'target_closed' ? '复用连接' : '连接 / 复用'}
              </button>
              <button
                disabled={
                  busy ||
                  !assetEnabled ||
                  Boolean(current?.lease) ||
                  current?.status === 'disconnected'
                }
                onClick={() => {
                  if (portal?.status !== 'logged_in') return setModal({ kind: 'portal' });
                  if (
                    window.confirm(
                      `重连 ${asset} 的 SSH 连接？此操作会结束当前 Shell，未保存的工作可能丢失。`,
                    )
                  )
                    void sessionAction('reconnect');
                }}
                title="结束当前连接并通过门户重新登录"
              >
                重连
              </button>
              <button
                ref={importLauncher}
                disabled={busy || !assetEnabled}
                onClick={() =>
                  perform(async () => {
                    const choices = readImportChoices(await call('discover'));
                    setModal((open) => open ?? { kind: 'import', choices, index: 0 });
                  })
                }
              >
                导入已有连接
              </button>
            </div>
            <div>
              <button
                disabled={busy || !canTakeOver}
                onClick={() =>
                  perform(async () => {
                    const leaseToken = await takeover(asset);
                    setTokens((t) => ({ ...t, [asset]: leaseToken }));
                  })
                }
              >
                {token ? '已接管' : current?.lease ? '只读旁观' : '接管终端'}
              </button>
              <button disabled={busy || !token} onClick={() => inputAction('release')}>
                释放
              </button>
              <button disabled={busy || !token} onClick={() => inputAction('interrupt')}>
                中断
              </button>
            </div>
          </div>
          <div className="terminal-split">
            <div className="terminal-shell">
              <div className="terminal-title">
                <span aria-hidden="true">● ● ●</span>
                <label>
                  字号{' '}
                  <select
                    aria-label="终端字号"
                    value={terminalFont}
                    onChange={(event) => changeTerminalFont(Number(event.target.value))}
                  >
                    {terminalFontSizes.map((size) => (
                      <option key={size} value={size}>
                        {size}
                      </option>
                    ))}
                  </select>
                </label>
                <span role="status" aria-label="终端状态" aria-atomic="true">
                  {terminalStatus()}
                </span>
              </div>
              {asset && (
                <WebTerminal
                  key={asset}
                  asset={asset}
                  token={token}
                  fontSize={terminalFont}
                  report={setNotice}
                  onConnection={setTerminalOnline}
                />
              )}
            </div>
            {token && (
              <FilePanel
                key={token}
                asset={asset}
                token={token}
                online={portal?.status === 'logged_in'}
                login={() => setModal({ kind: 'portal' })}
              />
            )}
          </div>
          <div className="terminal-footer">
            <span>
              {current?.lease
                ? `占用到期 ${new Date(current.lease.expiresAt).toLocaleTimeString()}`
                : '当前无占用'}
              {current?.activeOperation ? ' · 命令运行中' : ''}
            </span>
            <div>
              <button
                disabled={busy || occupiedByOther || !acceptsText}
                onClick={() => inputAction('confirm')}
              >
                确认终端可复用
              </button>
              <button
                className="danger"
                disabled={busy || Boolean(current?.lease) || current?.status === 'disconnected'}
                onClick={() => {
                  if (!window.confirm(`关闭 ${asset} 的 SSH 连接？此操作会结束当前 Shell。`))
                    return;
                  void perform(async () => {
                    await call('close', { asset });
                    followIfStillSelected(assetName);
                  });
                }}
              >
                关闭连接
              </button>
            </div>
          </div>
          {latest && (
            <details className="last-script" key={latest.id}>
              <summary>
                {latest.status === 'running' ? '执行中' : '最近执行'} ·{' '}
                {latest.kind === 'batch'
                  ? '逐步批处理'
                  : latest.executionMode === 'subshell'
                    ? '独立子 Shell'
                    : '当前 Shell'}{' '}
                · {latest.command.split('\n').length} 行
                {latest.status !== 'running' && ' · ' + labels[latest.status]}
                {latest.exitCode !== null && ' · 退出码 ' + latest.exitCode}
              </summary>
              <pre>{latest.command}</pre>
            </details>
          )}
          <CommandPanel
            key={draftKey}
            asset={asset}
            session={current}
            token={token}
            busy={busy}
            operations={recent}
            drafts={commandDrafts.current}
            draftKey={draftKey}
            perform={perform}
            notice={setNotice}
          />
          {report && <BatchHistory key={report.id} batch={report} />}
        </main>
      </div>
      {modal && (
        <dialog
          ref={showDialog}
          aria-label="配置与连接"
          className="modal-backdrop"
          onCancel={(event) => event.preventDefault()}
          onClick={(event) => {
            if (event.target === event.currentTarget && !busy) requestClose();
          }}
        >
          <div
            ref={panel}
            tabIndex={-1}
            onKeyDown={(event) => {
              if (event.key === 'Tab') {
                const stops = Array.from(
                  event.currentTarget.querySelectorAll<HTMLElement>(
                    'button, input, textarea, select, summary, a[href], [tabindex]',
                  ),
                ).filter(
                  (element) =>
                    element.tabIndex >= 0 &&
                    !element.matches(':disabled') &&
                    element.getClientRects().length,
                );
                const active = document.activeElement;
                const index = stops.findIndex((element) => element === active);
                if (
                  !stops.length ||
                  index === -1 ||
                  (event.shiftKey ? index === 0 : index === stops.length - 1)
                ) {
                  event.preventDefault();
                  (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
                }
                return;
              }
              if (event.key !== 'Escape' || isImeKey(event.nativeEvent) || busy) return;
              event.preventDefault();
              requestClose();
            }}
            className={`modal ${modal.kind === 'config' ? 'wide' : ''}`}
          >
            <div className="section-top">
              <h2>
                {modal.kind === 'config'
                  ? modal.index === undefined
                    ? '系统配置'
                    : '资产配置'
                  : modal.kind === 'portal'
                    ? '门户登录'
                    : '导入已有 tmux 连接'}
              </h2>
              {modal.kind !== 'config' && <button onClick={() => setModal(undefined)}>关闭</button>}
            </div>
            {modal.kind === 'portal' && portalBastion && (
              <PortalDialog
                key={portalTargetKey(portalBastion, portal)}
                bastion={portalBastion}
                portal={portal}
                saved={Boolean(state.portalCredentials[portalBastion.id])}
                busy={busy}
                perform={perform}
                close={() => setModal(undefined)}
                notice={setNotice}
              />
            )}
            {modal.kind === 'config' && (
              <ConfigEditor
                initial={modal.initial}
                stale={modal.revision !== state.configRevision}
                target={modal.index}
                ref={dismissEditor}
                close={() => setModal(undefined)}
                busy={busy}
                save={(config) =>
                  perform(async () => {
                    if (modal.revision !== state.configRevision)
                      throw new Error(
                        '配置在编辑期间发生变化。请保留所需内容，重新打开配置后再保存。',
                      );
                    const refreshed = await saveAndRefresh(config, modal.revision);
                    setModal(undefined);
                    if (refreshed && config.port !== state.config.port)
                      setNotice(`新端口 ${config.port} 已保存，重启后台后才会生效。`);
                  }, 'propagate')
                }
              />
            )}
            {modal.kind === 'import' && (
              <>
                <p>
                  登记到当前资产：<strong>{asset}</strong>。导入会将 tmux 会话命名为该资产，保留现有
                  SSH 连接。
                </p>
                <select
                  aria-label="已有连接"
                  disabled={busy}
                  value={modal.index}
                  onChange={(e) =>
                    setModal({ ...modal, index: Number(e.target.value), failure: undefined })
                  }
                >
                  {modal.choices.map((b, i) => (
                    <option value={i} key={`${b.socket}:${b.name}`}>
                      {b.name} · {b.socket}
                    </option>
                  ))}
                </select>
                {!modal.choices.length && <p>没有发现可导入的连接。</p>}
                {!busy && modal.failure && (
                  <div className="notice" role="alert">
                    {modal.failure}
                  </div>
                )}
                <div className="modal-actions">
                  <button
                    className="primary"
                    disabled={busy || !modal.choices.length}
                    onClick={() =>
                      perform(
                        async () => {
                          const b = modal.choices[modal.index];
                          await call('import', { asset, socket: b.socket, name: b.name });
                          setModal((open) => (open === modal ? undefined : open));
                        },
                        (failure) =>
                          setModal((open) => (open === modal ? { ...modal, failure } : open)),
                      )
                    }
                  >
                    导入连接
                  </button>
                </div>
              </>
            )}
          </div>
        </dialog>
      )}
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
