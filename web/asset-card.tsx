import { memo, type KeyboardEvent } from 'react';
import type { selectInventory } from './asset-filter';
import { accountLabel, labels } from './status-labels';

type AssetCardProps = {
  row: ReturnType<typeof selectInventory>['visibleAssets'][number];
  route?: string;
  limit: number;
  active: boolean;
  checked: boolean;
  favorite: boolean;
  busy: boolean;
  onCheck: (name: string, checked: boolean) => void;
  setAsset: (asset: string) => void;
  navigateAssets: (event: KeyboardEvent<HTMLButtonElement>) => void;
  setEnabled: (enabled: boolean, name: string) => void;
  toggleFavorite: (name: string) => void;
  openConfig: (index: number) => void;
};

export const AssetCard = memo(function AssetCard({
  row: { a, index, s, stats },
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
      <button
        type="button"
        role="switch"
        aria-checked={a.enabled !== false}
        aria-label={`连接开关 ${a.name}`}
        className={`switch asset-switch ${a.enabled !== false ? 'on' : ''}`}
        disabled={busy}
        title={a.enabled === false ? '启用此资产的连接' : '停用此资产的连接'}
        onClick={() => void setEnabled(a.enabled === false, a.name)}
      >
        <span className="switch-track">
          <span className="switch-knob" />
        </span>
      </button>
      <button
        type="button"
        aria-label={`收藏 ${a.name}`}
        aria-pressed={favorite}
        onClick={() => toggleFavorite(a.name)}
      >
        {favorite ? '★' : '☆'}
      </button>
      <button aria-label={`配置 ${a.name}`} onClick={() => openConfig(index)}>
        配置
      </button>
    </div>
  );
});
