import { matchingSession } from './asset-filter';
import { batchReport, batchSelection, outcomeCategory } from './batch-selection';
import { FilePanel } from './file-panel';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import './style.css';
import { ConfigEditor } from './config-editor';
import { assetOf, connectionStats, groupSessions } from '../src/shared';
import { call, leaseAction, takeover } from './rpc';
import { WebTerminal } from './web-terminal';
import { PortalDialog, portalDraftKey } from './portal-dialog';
import { CommandPanel, type CommandDraft } from './command-panel';
import { accountLabel, labels } from './status-labels';
import type { Batch, Config, SessionView, Binding, PortalState } from '../src/shared';
import { parseSnapshot, type Snapshot } from './snapshot';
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

function BatchHistory({ batch }: { batch: Batch }) {
  const [category, setCategory] = useState('');
  const { rows, counts, summary } = batchReport(batch);
  const filter = counts.has(category) ? category : '';
  return (
    <details className="history">
      <summary>
        上次批量登录：{labels[batch.status]} · {summary}
      </summary>
      {counts.size > 1 && (
        <label>
          筛选结果{' '}
          <select
            aria-label="筛选批量登录结果"
            value={filter}
            onChange={(event) => setCategory(event.target.value)}
          >
            <option value="">全部（{rows.length}）</option>
            {Array.from(counts, ([label, count]) => (
              <option key={label} value={label}>
                {label}（{count}）
              </option>
            ))}
          </select>
        </label>
      )}
      {rows
        .filter((row) => !filter || outcomeCategory(row.outcome) === filter)
        .map((r) => (
          <p key={r.asset}>
            {r.asset} · {r.outcome}
          </p>
        ))}
    </details>
  );
}

function isImeKey(event: KeyboardEvent) {
  // Some browsers report only 229 on the first or last key of a composition.
  return event.isComposing || event.keyCode === 229;
}

function readTerminalFont(): number {
  try {
    const saved = localStorage.getItem(terminalFontKey);
    return terminalFontSizes.find((size) => String(size) === saved) ?? defaultTerminalFont;
  } catch {
    return defaultTerminalFont;
  }
}

const assetSortKey = 'aiterm:assetSort';

function readAssetSort() {
  try {
    return localStorage.getItem(assetSortKey) === 'name';
  } catch {
    return false;
  }
}

const favoritesKey = 'aiterm:favorites';

function readFavorites(fallback: string[] = []): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(favoritesKey) ?? '[]');
    return Array.isArray(saved)
      ? saved.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return fallback;
  }
}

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

function App() {
  const [state, setState] = useState<Snapshot>();
  const [selection, setSelection] = useState(() => ({
    asset: new URLSearchParams(location.search).get('asset') ?? '',
  }));
  const { asset } = selection;
  function setAsset(next: string) {
    setSelection({ asset: next });
  }
  function followIfStillSelected(next: string) {
    // Identity distinguishes leaving and returning to the same connection during a request.
    setSelection((current) => (current === selection ? { asset: next } : current));
  }
  const [query, setQuery] = useState('');
  const [connectedOnly, setConnectedOnly] = useState(false);
  const [occupiedOnly, setOccupiedOnly] = useState(false);
  const [runningOnly, setRunningOnly] = useState(false);
  const [bastionFilter, setBastionFilter] = useState('');
  const [assetAvailability, setAssetAvailability] = useState('all');
  const [sortAssets, setSortAssets] = useState(readAssetSort);
  function toggleAssetSort() {
    setSortAssets(!sortAssets);
    try {
      if (sortAssets) localStorage.removeItem(assetSortKey);
      else localStorage.setItem(assetSortKey, 'name');
    } catch {
      // Keep this tab usable even when browser storage is blocked.
    }
  }
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [favorites, setFavorites] = useState<string[]>(readFavorites);
  const localOnly = useRef(false);
  useEffect(() => {
    function syncFavorites(event: StorageEvent) {
      if (!localOnly.current && (event.key === favoritesKey || event.key === null))
        setFavorites(readFavorites());
    }
    window.addEventListener('storage', syncFavorites);
    return () => window.removeEventListener('storage', syncFavorites);
  }, []);
  function toggleFavorite(name: string) {
    // A storage event from another tab may still be queued when we click.
    const saved = localOnly.current ? favorites : readFavorites(favorites);
    const next = favorites.includes(name)
      ? saved.filter((entry) => entry !== name)
      : [...new Set([...saved, name])];
    setFavorites(next);
    if (localOnly.current) return;
    try {
      localStorage.setItem(favoritesKey, JSON.stringify(next));
    } catch {
      localOnly.current = true;
    }
  }
  const [selected, setSelected] = useState<string[]>([]);
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [stateStream, setStateStream] = useState<keyof typeof stateStreamLabels>('connecting');
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [terminalOnline, setTerminalOnline] = useState(false);
  const [terminalFont, setTerminalFont] = useState(readTerminalFont);
  function changeTerminalFont(size: number) {
    setTerminalFont(size);
    try {
      localStorage.setItem(terminalFontKey, String(size));
    } catch {
      // Browser storage is optional; keep the selected size for this tab.
    }
  }
  const [modal, setModal] = useState<'config' | 'import' | 'portal' | undefined>();
  const [configIndex, setConfigIndex] = useState<number>();
  const [configInitial, setConfigInitial] = useState<Config>();
  const configRevisionAtOpen = useRef<string>(undefined);
  const [closeRequest, setCloseRequest] = useState(0);
  const [busy, setBusy] = useState(false);
  const requestPending = useRef(false);
  const [discovered, setDiscovered] = useState<Binding[]>([]);
  const [importIndex, setImportIndex] = useState(0);
  const batchRef = useRef('');
  const commandDrafts = useRef(new Map<string, CommandDraft>());
  const searchInput = useRef<HTMLInputElement>(null);
  const assetList = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!modal) return;
    const launcher = document.activeElement;
    dialog.current?.focus();
    return () => {
      if (launcher instanceof HTMLElement && launcher.isConnected) launcher.focus();
    };
  }, [modal]);
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (
        modal ||
        event.defaultPrevented ||
        isImeKey(event) ||
        event.repeat ||
        event.key !== '/' ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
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
  }, [modal]);
  function navigateAssets(event: ReactKeyboardEvent<HTMLInputElement | HTMLButtonElement>) {
    if (
      event.defaultPrevented ||
      isImeKey(event.nativeEvent) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    const fromSearch = event.currentTarget === searchInput.current;
    if (event.key === 'Escape') {
      if (fromSearch && !query) return;
      event.preventDefault();
      if (fromSearch) setQuery('');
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
    // Follow the rendered filter/sort order without activating a different session.
    const rows = assetList.current?.querySelectorAll<HTMLButtonElement>('.asset-body');
    if (!rows?.length) return;
    const last = rows.length - 1;
    const current = fromSearch
      ? -1
      : Array.from(rows).findIndex((row) => row === event.currentTarget);
    if (!fromSearch && current < 0) return;
    let next = 0;
    if (paging) {
      // Cards vary in height and the narrow layout scrolls horizontally.
      const list = assetList.current!;
      const horizontal = getComputedStyle(list).display === 'flex';
      const span = horizontal ? list.clientWidth : window.innerHeight;
      const position = (i: number) => rows[i].getBoundingClientRect()[horizontal ? 'left' : 'top'];
      const origin = position(current);
      const step = key === 'PageDown' ? 1 : -1;
      next = current;
      while (next + step >= 0 && next + step <= last) {
        if (next !== current && Math.abs(position(next + step) - origin) >= span) break;
        next += step;
      }
    }
    if (key === 'End') next = last;
    if (key === 'ArrowUp') next = fromSearch ? last : Math.max(0, current - 1);
    if (key === 'ArrowDown') next = Math.min(last, current + 1);
    event.preventDefault();
    rows[next].focus();
  }
  const activeBatch = state?.batches.find((b) => b.status === 'running' || b.status === 'paused');
  function controlBatch(action: 'retry' | 'skip' | 'cancel') {
    if (!activeBatch) return;
    const { id, index } = activeBatch;
    return perform(() => call('batch_action', { id, action, expectedIndex: index }));
  }
  const leaseSeconds = state?.config.leaseSeconds ?? 300;
  useEffect(() => {
    const events = new EventSource('/api/events');
    const initialTimeout = window.setTimeout(() => setStateStream('reconnecting'), 8000);
    events.onmessage = (event) => {
      try {
        const next = parseSnapshot(JSON.parse(event.data));
        if (!next) throw new Error('invalid snapshot');
        clearTimeout(initialTimeout);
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
      events.close();
    };
  }, [connectionAttempt]);
  useEffect(() => {
    if (state && !state.config.assets.some((a) => a.name === assetOf(asset)))
      setAsset(state.config.assets[0]?.name ?? '');
    if (state)
      setSelected((names) =>
        names.filter((name) =>
          state.config.assets.some((a) => a.name === name && a.enabled !== false),
        ),
      );
  }, [state, asset]);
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
    const resume = () => {
      if (!document.hidden) renew();
    };
    const timer = setInterval(renew, Math.min(15000, (leaseSeconds * 1000) / 3));
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('online', resume);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('online', resume);
    };
  }, [tokens, leaseSeconds]);
  useEffect(() => {
    if (!state || (asset && !state.config.assets.some((a) => a.name === assetOf(asset)))) return;
    const url = new URL(location.href);
    if (asset) url.searchParams.set('asset', asset);
    else url.searchParams.delete('asset');
    if (url.href === location.href) return;
    try {
      history.replaceState(history.state, '', url);
    } catch {
      // Browsers may throttle history writes. Keep the workspace and retry on the next snapshot.
    }
  }, [asset, state]);
  const current = state?.sessions.find((s) => s.asset === asset);
  const configAsset = state?.config.assets.find((a) => a.name === assetOf(asset));
  const assetEnabled = Boolean(configAsset && configAsset.enabled !== false);
  const allEnabled =
    Boolean(state?.config.assets.length) &&
    (state?.config.assets.every((a) => a.enabled !== false) ?? false);
  const portalBastion = state?.config.bastions.find(
    (b) => b.id === (configAsset?.bastion ?? state?.config.bastions[0]?.id),
  );
  const draftKey = JSON.stringify([
    asset,
    configAsset?.ip,
    configAsset?.username,
    portalBastion?.id,
    portalBastion?.host,
    portalBastion?.portalUrl,
  ]);
  const portal = portalBastion ? state?.portal?.[portalBastion.id] : undefined;
  const portalKey =
    modal === 'portal' && portalBastion ? portalDraftKey(portalBastion, portal) : undefined;
  const activePortal = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    activePortal.current = portalKey;
    return () => {
      activePortal.current = undefined;
    };
  }, [portalKey]);
  const token = Object.hasOwn(tokens, asset) ? tokens[asset] : undefined;
  async function perform<T>(fn: () => Promise<T>) {
    if (requestPending.current) return;
    requestPending.current = true;
    setBusy(true);
    setNotice('');
    try {
      return await fn();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '操作未完成。请先检查当前状态。');
    } finally {
      requestPending.current = false;
      setBusy(false);
    }
  }
  function openConfig(index?: number, add = false) {
    configRevisionAtOpen.current = state!.configRevision;
    const draft = structuredClone(state!.config);
    if (add) {
      index = draft.assets.length;
      draft.assets.push({ name: '', ip: '', bastion: draft.bastions[0]?.id ?? '', enabled: false });
    }
    setConfigInitial(draft);
    setConfigIndex(index);
    setCloseRequest(0);
    setModal('config');
  }
  async function saveAndRefresh(config: Config, expectedRevision: string) {
    await call('config_save', { config, expectedRevision });
    try {
      const response = await fetch('/api/state');
      const refreshed = response.ok ? parseSnapshot(await response.json()) : undefined;
      if (!refreshed) throw new Error('invalid snapshot');
      setState(refreshed);
      return true;
    } catch {
      setNotice('配置已保存，但界面未能刷新。请重新连接后核对，无需再次保存。');
      return false;
    }
  }
  function setEnabled(enabled: boolean, names?: string[]) {
    const config = structuredClone(state!.config);
    for (const a of config.assets) if (!names || names.includes(a.name)) a.enabled = enabled;
    return perform(async () => {
      await saveAndRefresh(config, state!.configRevision);
    });
  }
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
  function reconnectStateStream() {
    setStateStream('connecting');
    setConnectionAttempt((attempt) => attempt + 1);
  }
  const canRetryStateStream = stateStream === 'reconnecting' || stateStream === 'disconnected';
  if (!state)
    return (
      <main className="loading">
        <p role="status">
          {canRetryStateStream ? '无法连接本机会话后台。' : '正在连接本机会话后台…'}
        </p>
        {canRetryStateStream && (
          <button type="button" onClick={reconnectStateStream}>
            重新连接
          </button>
        )}
      </main>
    );
  const routes =
    state.config.bastions.length > 1 || bastionFilter
      ? new Map(
          state.config.bastions.map(({ id, name }) => [
            id,
            name && name !== id ? `${name}（${id}）` : id,
          ]),
        )
      : undefined;
  const groups = groupSessions(state.sessions);
  const connections = groups.get(assetOf(asset)) ?? [];
  const { usedSlots, runningCount } = connectionStats(connections);
  const limit = state.config.maxSshConnections;
  const occupiedByOther = Boolean(current?.lease && !token);
  const canTakeOver =
    !current?.lease && ['ready', 'needs_attention', 'recovering'].includes(current?.status ?? '');
  function terminalStatus() {
    if (!asset) return '请选择资产';
    if (!terminalOnline) return '终端重连中…';
    if (token) return '你已获得输入权';
    if (current?.lease) return `只读监控 · ${current.lease.owner} 占用中`;
    if (!assetEnabled) return '只读监控 · 资产已停用';
    return canTakeOver
      ? '只读监控 · 接管后可输入'
      : `只读监控 · ${labels[current?.status ?? 'disconnected']}`;
  }
  function addConnection() {
    if (!configAsset) return;
    if (portal?.status !== 'logged_in') {
      setModal('portal');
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
  const visibleAssets = state.config.assets.flatMap((a, index) => {
    if (bastionFilter && a.bastion !== bastionFilter) return [];
    if (favoriteOnly && !favorites.includes(a.name)) return [];
    if (assetAvailability !== 'all' && (a.enabled !== false) !== (assetAvailability === 'enabled'))
      return [];
    const rows: SessionView[] = groups.get(a.name) ?? [
      { asset: a.name, ip: a.ip, status: 'disconnected' },
    ];
    const stats = connectionStats(rows);
    const s = matchingSession(a, rows, { connectedOnly, occupiedOnly, runningOnly, query });
    return s ? [{ a, index, s, stats }] : [];
  });
  if (sortAssets)
    visibleAssets.sort((x, y) => x.a.name.localeCompare(y.a.name, undefined, { numeric: true }));
  const enabledNames = visibleAssets.filter(({ a }) => a.enabled !== false).map(({ a }) => a.name);
  const { checked, visibleSelection, hiddenSelection } = batchSelection(enabledNames, selected);
  const filtering = Boolean(
    query.trim() ||
    connectedOnly ||
    occupiedOnly ||
    runningOnly ||
    favoriteOnly ||
    bastionFilter ||
    assetAvailability !== 'all',
  );
  function clearAssetFilters() {
    setQuery('');
    setConnectedOnly(false);
    setOccupiedOnly(false);
    setBastionFilter('');
    setAssetAvailability('all');
    setFavoriteOnly(false);
    setRunningOnly(false);
  }
  const recent = state.operations.filter((o) => o.asset === asset);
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
          {canRetryStateStream && (
            <button type="button" onClick={reconnectStateStream}>
              重新连接
            </button>
          )}
          {portalBastion && (
            <button
              type="button"
              className={`portal-status ${portal?.status ?? 'logged_out'}`}
              onClick={() => setModal('portal')}
              title={portal?.message ?? `${portalBastion.name} 门户会话`}
            >
              <span className={`dot ${portal?.status === 'logged_in' ? 'on' : ''}`} />
              <span className="portal-label">{portalLabels[portal?.status ?? 'logged_out']}</span>
            </button>
          )}
          <button
            type="button"
            role="switch"
            aria-checked={allEnabled}
            aria-label="全部资产连接"
            className={`switch global-switch ${allEnabled ? 'on' : ''}`}
            disabled={busy || !state.config.assets.length}
            title={allEnabled ? '停用全部资产连接' : '启用全部资产连接'}
            onClick={() => void setEnabled(!allEnabled)}
          >
            <span className="switch-track">
              <span className="switch-knob" />
            </span>
            <span className="switch-label">全部资产</span>
          </button>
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
            <button onClick={() => openConfig(undefined, true)}>添加资产</button>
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
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="button"
              aria-pressed={favoriteOnly}
              onClick={() => setFavoriteOnly(!favoriteOnly)}
            >
              只看收藏
            </button>
            <button
              type="button"
              aria-pressed={connectedOnly}
              onClick={() => setConnectedOnly(!connectedOnly)}
            >
              已连接
            </button>
            <button
              type="button"
              aria-pressed={runningOnly}
              onClick={() => setRunningOnly(!runningOnly)}
            >
              执行中
            </button>
            <button aria-pressed={occupiedOnly} onClick={() => setOccupiedOnly(!occupiedOnly)}>
              占用中
            </button>
          </div>
          <div className="select-tools">
            {routes && (
              <select
                aria-label="按堡垒机筛选资产"
                value={bastionFilter}
                onChange={(event) => setBastionFilter(event.target.value)}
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
              onChange={(event) => setAssetAvailability(event.target.value)}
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
            {visibleAssets.map(({ a, index, s, stats }) => {
              return (
                <div className={`asset ${assetOf(asset) === a.name ? 'active' : ''}`} key={a.name}>
                  <input
                    type="checkbox"
                    aria-label={`选择 ${a.name}`}
                    checked={a.enabled !== false && checked.has(a.name)}
                    disabled={a.enabled === false}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...selected, a.name]
                          : selected.filter((n) => n !== a.name),
                      )
                    }
                  />
                  <button
                    className="asset-body"
                    onKeyDown={navigateAssets}
                    aria-current={assetOf(asset) === a.name ? 'true' : undefined}
                    onClick={() => {
                      setAsset(s.asset);
                    }}
                  >
                    <strong>{a.name}</strong>
                    <span>
                      {a.ip} · {accountLabel(s, a.username)}
                    </span>
                    {routes && (
                      <small className="asset-route">
                        堡垒机：{routes.get(a.bastion) ?? a.bastion}
                      </small>
                    )}
                    {s.asset !== a.name && <small className="asset-target">打开 {s.asset}</small>}
                    {s.lease && (
                      <small className="asset-lease">
                        {s.lease.purpose ? `${s.lease.purpose} · ` : ''}
                        {s.lease.owner}
                      </small>
                    )}
                    <small>
                      <i className={`status-dot ${s.status}`} />
                      {a.enabled === false ? '已停用' : labels[s.status]}
                      {' · SSH ' +
                        stats.connectionCount +
                        '/' +
                        limit +
                        ' · ' +
                        stats.runningCount +
                        ' 执行中'}
                    </small>
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={a.enabled !== false}
                    aria-label={`连接开关 ${a.name}`}
                    className={`switch asset-switch ${a.enabled !== false ? 'on' : ''}`}
                    disabled={busy}
                    title={a.enabled === false ? '启用此资产的连接' : '停用此资产的连接'}
                    onClick={() => void setEnabled(a.enabled === false, [a.name])}
                  >
                    <span className="switch-track">
                      <span className="switch-knob" />
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`收藏 ${a.name}`}
                    aria-pressed={favorites.includes(a.name)}
                    onClick={() => toggleFavorite(a.name)}
                  >
                    {favorites.includes(a.name) ? '★' : '☆'}
                  </button>
                  <button aria-label={`配置 ${a.name}`} onClick={() => openConfig(index)}>
                    配置
                  </button>
                </div>
              );
            })}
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
                    ? setModal('portal')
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
                  if (portal?.status !== 'logged_in') return setModal('portal');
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
                disabled={busy || !assetEnabled}
                onClick={() =>
                  perform(async () => {
                    setDiscovered(await call('discover'));
                    setImportIndex(0);
                    setModal('import');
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
                login={() => setModal('portal')}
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
                disabled={
                  busy ||
                  occupiedByOther ||
                  !['needs_attention', 'ready'].includes(current?.status ?? '')
                }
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
                    followIfStillSelected(assetOf(asset));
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
          {state.batches
            .filter((b) => b.status === 'completed' || b.status === 'cancelled')
            .slice(-1)
            .map((b) => (
              <BatchHistory key={b.id} batch={b} />
            ))}
        </main>
      </div>
      {modal && (
        <div
          className="modal-backdrop"
          onClick={(event) => {
            if (event.target !== event.currentTarget || busy) return;
            if (modal === 'config') setCloseRequest((n) => n + 1);
            else {
              setModal(undefined);
            }
          }}
        >
          <div
            ref={dialog}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="配置与连接"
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
              if (modal === 'config') setCloseRequest((n) => n + 1);
              else setModal(undefined);
            }}
            className={`modal ${modal === 'config' ? 'wide' : ''}`}
          >
            <div className="section-top">
              <h2>
                {modal === 'config'
                  ? configIndex === undefined
                    ? '系统配置'
                    : '资产配置'
                  : modal === 'portal'
                    ? '门户登录'
                    : '导入已有 tmux 连接'}
              </h2>
              {modal !== 'config' && (
                <button
                  onClick={() => {
                    setModal(undefined);
                  }}
                >
                  关闭
                </button>
              )}
            </div>
            {modal === 'portal' && portalBastion && (
              <PortalDialog
                key={portalKey}
                activePortal={activePortal}
                bastion={portalBastion}
                portal={portal}
                saved={Boolean(state.portalCredentials[portalBastion.id])}
                busy={busy}
                perform={perform}
                close={() => setModal(undefined)}
                notice={setNotice}
              />
            )}
            {modal === 'config' && (
              <ConfigEditor
                initial={configInitial!}
                stale={configRevisionAtOpen.current !== state.configRevision}
                assetIndex={configIndex}
                closeRequest={closeRequest}
                close={() => setModal(undefined)}
                busy={busy}
                save={async (config) => {
                  const expectedRevision = configRevisionAtOpen.current;
                  if (!expectedRevision || expectedRevision !== state.configRevision)
                    throw new Error(
                      '配置在编辑期间发生变化。请保留所需内容，重新打开配置后再保存。',
                    );
                  if (requestPending.current) return;
                  requestPending.current = true;
                  setBusy(true);
                  try {
                    const refreshed = await saveAndRefresh(config, expectedRevision);
                    setModal(undefined);
                    if (refreshed && config.port !== state.config.port)
                      setNotice(`新端口 ${config.port} 已保存，重启后台后才会生效。`);
                  } finally {
                    requestPending.current = false;
                    setBusy(false);
                  }
                }}
              />
            )}
            {modal === 'import' && (
              <>
                <p>
                  登记到当前资产：<strong>{asset}</strong>。导入会将 tmux 会话命名为该资产，保留现有
                  SSH 连接。
                </p>
                <select
                  aria-label="已有连接"
                  value={importIndex}
                  onChange={(e) => setImportIndex(Number(e.target.value))}
                >
                  {discovered.map((b, i) => (
                    <option value={i} key={`${b.socket}:${b.pane}`}>
                      {b.name} · {b.socket}
                    </option>
                  ))}
                </select>
                {!discovered.length && <p>没有发现可导入的连接。</p>}
                <div className="modal-actions">
                  <button
                    className="primary"
                    disabled={busy || !discovered.length}
                    onClick={() =>
                      perform(async () => {
                        const b = discovered[importIndex];
                        await call('import', { asset, socket: b.socket, name: b.name });
                        setModal(undefined);
                      })
                    }
                  >
                    导入连接
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
