import { dequal } from 'dequal/lite';
import { memo, type KeyboardEvent } from 'react';
import type { selectInventory } from './asset-filter';
import { accountLabel, labels } from './status-labels';

type ConnectionSwitchProps = {
  name?: string;
  enabled: boolean;
  partial?: boolean;
  disabled: boolean;
  setEnabled: (enabled: boolean, name?: string) => void;
};

export function ConnectionSwitch({
  name,
  enabled,
  partial,
  disabled,
  setEnabled,
}: ConnectionSwitchProps) {
  const action = enabled ? '停用' : '启用';
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label={name ? `连接开关 ${name}` : '全部资产连接'}
      aria-description={partial ? '部分资产已启用，点击将启用全部资产连接。' : undefined}
      className={`switch ${name ? 'asset' : 'global'}-switch ${enabled ? 'on' : ''}`}
      disabled={disabled}
      title={action + (name ? '此资产的连接' : '全部资产连接')}
      onClick={() => setEnabled(!enabled, name)}
    >
      <span className="switch-track">
        <span className="switch-knob" />
      </span>
      {!name && <span className="switch-label">{partial ? '部分启用' : '全部资产'}</span>}
    </button>
  );
}

type Rows = ReturnType<typeof selectInventory>['visibleAssets'];
type Controls = {
  limit: number;
  busy: boolean;
  onCheck: (name: string, checked: boolean) => void;
  setAsset: (asset: string) => void;
  navigateAssets: (event: KeyboardEvent<HTMLButtonElement>) => void;
  setEnabled: ConnectionSwitchProps['setEnabled'];
  toggleFavorite: (name: string, marked: boolean) => void;
  openConfig: (index: number) => void;
};

type AssetCardProps = Controls &
  Rows[number] & {
    route?: string;
    active: boolean;
    checked: boolean;
    favorite: boolean;
  };

function AssetCard({
  a,
  index,
  s,
  stats,
  route,
  limit,
  active,
  checked,
  favorite,
  busy,
  onCheck,
  setAsset,
  navigateAssets,
  setEnabled,
  toggleFavorite,
  openConfig,
}: AssetCardProps) {
  return (
    <div className={`asset ${active ? 'active' : ''}`}>
      <input
        type="checkbox"
        aria-label={`选择 ${a.name}`}
        checked={a.enabled !== false && checked}
        disabled={a.enabled === false}
        onChange={(event) => onCheck(a.name, event.currentTarget.checked)}
      />
      <button
        className="asset-body"
        onKeyDown={navigateAssets}
        aria-current={active ? 'true' : undefined}
        onClick={() => setAsset(s.asset)}
      >
        <strong>{a.name}</strong>
        <span>
          {a.ip} · {accountLabel(s, a.username)}
        </span>
        {route && <small className="asset-route">堡垒机：{route}</small>}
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
          {' · SSH ' + stats.connectionCount + '/' + limit + ' · ' + stats.runningCount + ' 执行中'}
        </small>
      </button>
      <ConnectionSwitch
        name={a.name}
        enabled={a.enabled !== false}
        disabled={busy}
        setEnabled={setEnabled}
      />
      <button
        type="button"
        className="favorite"
        aria-label={`收藏 ${a.name}`}
        aria-pressed={favorite}
        onClick={() => toggleFavorite(a.name, favorite)}
      >
        <svg
          aria-hidden="true"
          width="15"
          height="15"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
          fill={favorite ? 'currentColor' : 'none'}
        >
          <path d="m12 2 3 6.5 7 1-5 5 1.2 7L12 18l-6.2 3.5 1.2-7-5-5 7-1Z" />
        </svg>
      </button>
      <button aria-label={`配置 ${a.name}`} onClick={() => openConfig(index)}>
        配置
      </button>
    </div>
  );
}

// A changed session rebuilds the groups, not necessarily the displayed cards.
// Include every prop, especially handlers bound to a specific config revision.
const MemoAssetCard = memo(AssetCard, dequal);

export const AssetCards = memo(function AssetCards({
  rows,
  routes,
  active,
  checked,
  favorites,
  ...controls
}: Controls & {
  rows: Rows;
  routes?: ReadonlyMap<string, string>;
  active: string;
  checked: ReadonlySet<string>;
  favorites: ReadonlySet<string>;
}) {
  return rows.map((row) => (
    <MemoAssetCard
      key={row.a.name}
      {...row}
      {...controls}
      route={routes && (routes.get(row.a.bastion) ?? row.a.bastion)}
      active={active === row.a.name}
      checked={checked.has(row.a.name)}
      favorite={favorites.has(row.a.name)}
    />
  ));
});
