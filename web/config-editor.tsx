import { useState, useRef, useEffect } from 'react';
import { assetIp } from './snapshot';
import { identifierPattern, type Asset, type Config } from '../src/shared';

function leaseDuration(seconds: number) {
  if (!Number.isInteger(seconds) || seconds < 10 || seconds > 86400) return;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return [hours && `${hours} 小时`, minutes && `${minutes} 分钟`, remainder && `${remainder} 秒`]
    .filter(Boolean)
    .join(' ');
}

function bastionIdErrors(bastions: Config['bastions']) {
  const first = new Map<string, number>();
  const errors: string[] = [];
  const duplicate = (index: number) => `与堡垒机 ${index + 1} 的标识重复，请使用不同的标识。`;
  bastions.forEach(({ id }, index) => {
    if (!id) return;
    if (!identifierPattern.test(id)) {
      errors[index] = '堡垒机标识限 1 至 64 个字符，只能使用英文字母、数字、下划线和短横线。';
      return;
    }
    const other = first.get(id);
    if (other === undefined) first.set(id, index);
    else {
      errors[other] ??= duplicate(index);
      errors[index] = duplicate(other);
    }
  });
  return errors;
}

export function ConfigEditor({
  initial,
  stale,
  busy,
  save,
  assetIndex,
  close,
  closeRequest,
}: {
  initial: Config;
  stale: boolean;
  busy: boolean;
  assetIndex?: number;
  close: () => void;
  closeRequest: number;
  save: (config: Config) => Promise<unknown>;
}) {
  const { assets, ...settings } = initial;
  const originalAsset = assetIndex === undefined ? undefined : assets[assetIndex];
  const [draft, setDraft] = useState(originalAsset);
  const [config, setConfig] = useState(settings);
  const [error, setError] = useState('');
  const [confirmClose, setConfirmClose] = useState(false);
  const [removed, setRemoved] = useState(false);
  // Links belong to the original row, not the ID being typed. Null marks a new row.
  const [originalLinks] = useState(() => {
    if (assetIndex !== undefined) return [];
    const names = new Map<string, string[]>();
    for (const { bastion, name } of assets) {
      const group = names.get(bastion);
      if (group) group.push(name);
      else names.set(bastion, [name]);
    }
    return initial.bastions.map(({ id }) => names.get(id)?.join('、') ?? '');
  });
  const [links, setLinks] = useState<(string | null)[]>(originalLinks);
  const form = useRef<HTMLFormElement>(null);
  const assetName = useRef<HTMLInputElement>(null);
  const wasRemoved = useRef(false);
  useEffect(() => {
    // Restore keyboard focus after undo or reset, not when the dialog first opens.
    if (wasRemoved.current && !removed) assetName.current?.focus();
    wasRemoved.current = removed;
  }, [removed]);
  const lastField = useRef<HTMLInputElement | HTMLSelectElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const continueEditing = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirmClose) continueEditing.current?.focus();
  }, [confirmClose]);
  const duration = leaseDuration(config.leaseSeconds);
  // Adding an asset starts with a blank placeholder, not a persisted entry.
  const discardedNewAsset = removed && !originalAsset?.name;
  const formChanged =
    removed || JSON.stringify(draft ?? config) !== JSON.stringify(originalAsset ?? settings);
  const dirty = formChanged && !discardedNewAsset;
  useEffect(() => {
    if (!dirty) return;
    function protectDraft(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', protectDraft);
    return () => window.removeEventListener('beforeunload', protectDraft);
  }, [dirty]);
  const asset = removed ? undefined : draft;
  const multipleBastions = config.bastions.length > 1;
  const bastionHost =
    multipleBastions && asset && config.bastions.find((b) => b.id === asset.bastion)?.host;
  function nameError() {
    if (!asset?.name) return;
    if (!identifierPattern.test(asset.name))
      return '服务器名称限 1 至 64 个字符，只能使用英文字母、数字、下划线和短横线。';
    if (assets.some((other, i) => i !== assetIndex && other.name === asset.name))
      return '已有同名资产，请改用不同的名称。';
  }
  const invalidName = nameError();
  // Match the store's z.ipv4() rule; leave empty addresses to native required validation.
  const invalidIp = Boolean(asset?.ip && !assetIp.safeParse(asset.ip).success);
  const duplicateConnection =
    asset &&
    assets.find(
      (other, index) =>
        index !== assetIndex &&
        other.bastion === asset.bastion &&
        other.ip === asset.ip &&
        (other.username ?? '') === (asset.username ?? ''),
    );
  const connectionHint = duplicateConnection ? 'duplicate-connection' : undefined;
  const fieldHints: Partial<Record<keyof Asset, string>> = {
    name: invalidName ? 'invalid-asset-name' : undefined,
    ip: invalidIp ? 'invalid-asset-ip' : connectionHint,
    username: connectionHint,
  };
  const idErrors = assetIndex === undefined ? bastionIdErrors(config.bastions) : [];
  const cannotSave =
    busy ||
    stale ||
    discardedNewAsset ||
    Boolean(invalidName) ||
    invalidIp ||
    Boolean(duplicateConnection) ||
    idErrors.length > 0;
  function updateAsset(values: Partial<Asset>) {
    if (asset) setDraft({ ...asset, ...values });
  }
  function dismiss() {
    if (busy) return;
    if (!dirty) return close();
    setConfirmClose(true);
  }
  useEffect(() => {
    if (closeRequest) dismiss();
  }, [closeRequest]);
  return (
    <form
      ref={form}
      onFocus={({ target }) => {
        if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement)
          lastField.current = target;
      }}
      onSubmit={async (event) => {
        event.preventDefault();
        if (cannotSave) return;
        setError('');
        try {
          // Rebuild the list only when submitting an asset edit or deletion.
          const nextAssets = removed
            ? assets.filter((_, i) => i !== assetIndex)
            : draft
              ? assets.map((row, i) => (i === assetIndex ? draft : row))
              : assets;
          await save({ ...config, assets: nextAssets });
        } catch (error) {
          setError(error instanceof Error ? error.message : '保存失败，请重试。');
        }
      }}
    >
      {assetIndex !== undefined && (
        <p>
          连接参数在下次连接时生效。删除或重命名已连接资产前，请先关闭连接。门户中有多个可用账号时，请填写服务器用户名。
        </p>
      )}
      {stale && !busy ? (
        <p role="alert">配置在编辑期间发生变化。请先复制需要保留的内容，再关闭并重新打开配置。</p>
      ) : (
        error && <p role="alert">{error}</p>
      )}
      {assetIndex === undefined && (
        <fieldset disabled={busy} className="config-fields">
          <legend>堡垒机</legend>
          {config.bastions.map((bastion, index) => {
            const linked = links[index];
            const idError = linked ? undefined : idErrors[index];
            const hint = linked
              ? `linked-bastion-${index}`
              : idError
                ? `invalid-bastion-${index}`
                : undefined;
            return (
              <fieldset key={index}>
                <legend>堡垒机 {index + 1}</legend>
                <div className="config-grid">
                  {(['id', 'name', 'host', 'fingerprint', 'portalUrl'] as const).map((field) => (
                    <label key={field}>
                      {
                        {
                          id: '标识',
                          name: '显示名称',
                          host: '主机地址',
                          fingerprint: 'SSH 指纹（可选）',
                          portalUrl: '门户地址（可选，默认 https://主机/shterm）',
                        }[field]
                      }
                      <input
                        autoFocus={field === 'id' && linked === null && index === links.length - 1}
                        readOnly={field === 'id' && Boolean(linked)}
                        aria-invalid={field === 'id' && idError ? true : undefined}
                        aria-describedby={field === 'id' ? hint : undefined}
                        required={field !== 'fingerprint' && field !== 'portalUrl'}
                        placeholder={field === 'portalUrl' ? 'https://域名/shterm' : undefined}
                        value={bastion[field] ?? ''}
                        onChange={(event) =>
                          setConfig({
                            ...config,
                            bastions: config.bastions.map((b, i) =>
                              i === index
                                ? {
                                    ...b,
                                    [field]: event.target.value || undefined,
                                  }
                                : b,
                            ),
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
                {idError && (
                  <p id={hint} role="alert">
                    {idError}
                  </p>
                )}
                {Boolean(linked) && (
                  <p id={hint}>
                    标识只读，改名请修改显示名称。如需修改标识或删除堡垒机，请先调整关联资产：
                    {linked}
                  </p>
                )}
                <button
                  type="button"
                  className="danger"
                  disabled={Boolean(linked)}
                  aria-describedby={hint}
                  onClick={() => {
                    setLinks(links.filter((_, i) => i !== index));
                    setConfig({
                      ...config,
                      bastions: config.bastions.filter((_, i) => i !== index),
                    });
                  }}
                >
                  删除堡垒机 {index + 1}
                </button>
              </fieldset>
            );
          })}
          <button
            type="button"
            onClick={() => {
              setLinks([...links, null]);
              setConfig({
                ...config,
                bastions: [...config.bastions, { id: '', name: '', host: '' }],
              });
            }}
          >
            添加堡垒机
          </button>
        </fieldset>
      )}
      {asset && assetIndex !== undefined && (
        <fieldset disabled={busy} className="config-fields">
          <legend>服务器</legend>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={asset.enabled !== false}
              onChange={(event) => {
                // Preserve the implicit enabled default when undoing a toggle.
                const checked = event.target.checked;
                updateAsset({
                  enabled: checked && originalAsset?.enabled === undefined ? undefined : checked,
                });
              }}
            />
            允许建立新连接
          </label>
          <fieldset>
            <legend>服务器 {assetIndex + 1}</legend>
            <div className="config-grid">
              {(['name', 'ip', 'username', 'promptPattern'] as const).map((field) => (
                <label key={field}>
                  {
                    {
                      name: '服务器名称',
                      ip: 'IP 地址',
                      username: '服务器用户名（可选）',
                      promptPattern: 'Shell 提示符正则（可选）',
                    }[field]
                  }
                  <input
                    ref={field === 'name' ? assetName : undefined}
                    required={field === 'name' || field === 'ip'}
                    aria-invalid={fieldHints[field] ? true : undefined}
                    aria-describedby={fieldHints[field]}
                    value={asset[field] ?? ''}
                    onChange={(event) => updateAsset({ [field]: event.target.value || undefined })}
                  />
                </label>
              ))}
              {invalidName && <p id="invalid-asset-name">{invalidName}</p>}
              {invalidIp && (
                <p id="invalid-asset-ip" role="alert">
                  请输入有效的 IPv4 地址，例如 192.0.2.10。每段为 0 至 255，不加前导零。
                </p>
              )}
              <label>
                所属堡垒机
                <select
                  required
                  aria-invalid={connectionHint ? true : undefined}
                  aria-describedby={
                    [bastionHost && 'bastion-host', connectionHint].filter(Boolean).join(' ') ||
                    undefined
                  }
                  value={asset.bastion}
                  onChange={(event) => updateAsset({ bastion: event.target.value })}
                >
                  <option value="">请选择堡垒机</option>
                  {config.bastions.map((b, i) => (
                    <option key={i} value={b.id}>
                      {multipleBastions ? `${b.name}（${b.id}）` : b.name || b.id}
                    </option>
                  ))}
                </select>
              </label>
              {bastionHost && <p id="bastion-host">主机地址：{bastionHost}</p>}
              {duplicateConnection && (
                <p id={connectionHint} role="alert">
                  与资产「{duplicateConnection.name}」的连接重复。请修改堡垒机、IP
                  地址或服务器用户名。
                </p>
              )}
            </div>
            <button
              type="button"
              className="danger"
              onClick={() => {
                if (!originalAsset?.name) setConfirmClose(false);
                setRemoved(true);
              }}
            >
              删除服务器 {assetIndex + 1}
            </button>
          </fieldset>
        </fieldset>
      )}
      {removed && (
        <p role="status">
          {originalAsset?.name
            ? `待删除：${originalAsset.name}（${originalAsset.ip}），保存后生效。`
            : '已移除未保存的新资产，不影响现有资产。'}{' '}
          <button autoFocus type="button" disabled={busy} onClick={() => setRemoved(false)}>
            撤销删除
          </button>
        </p>
      )}
      {assetIndex === undefined && (
        <fieldset disabled={busy} className="config-fields">
          <legend>后台设置</legend>
          <div className="config-grid">
            <div>
              <label htmlFor="lease-seconds">
                占用时长（秒）
                <input
                  id="lease-seconds"
                  aria-describedby="lease-preview"
                  aria-invalid={!duration || undefined}
                  required
                  type="number"
                  min={10}
                  max={86400}
                  value={config.leaseSeconds}
                  onChange={(event) =>
                    setConfig({ ...config, leaseSeconds: Number(event.target.value) })
                  }
                />
              </label>
              <p id="lease-preview" aria-live="polite">
                {duration ? `占用时长：${duration}` : '请输入 10 至 86400 之间的整数秒。'}
              </p>
            </div>
            <label>
              每个资产的 SSH 并行上限
              <input
                type="number"
                required
                min={1}
                step={1}
                value={config.maxSshConnections}
                onChange={(event) =>
                  setConfig({ ...config, maxSshConnections: Number(event.target.value) })
                }
              />
            </label>
            <label>
              网页端口
              <input
                required
                type="number"
                min={1024}
                max={65535}
                value={config.port}
                onChange={(event) => setConfig({ ...config, port: Number(event.target.value) })}
              />
            </label>
          </div>
          <p>
            SSH 默认最多并行 3 条。调低上限不会断开已有连接。SFTP 始终只用 1
            条连接。网页端口修改后需重启后台生效。
          </p>
        </fieldset>
      )}
      {confirmClose && (
        <div role="alert">
          <p>{stale ? '当前草稿无法保存，确定放弃修改？' : '配置已修改，是否保存？'}</p>
          <button
            type="button"
            disabled={cannotSave}
            onClick={() => {
              setConfirmClose(false);
              form.current?.requestSubmit();
            }}
          >
            保存并关闭
          </button>
          <button type="button" disabled={busy} onClick={close}>
            不保存
          </button>
          <button
            ref={continueEditing}
            type="button"
            disabled={busy}
            onClick={() => {
              setConfirmClose(false);
              // The edited field may have been removed from the draft.
              const field = lastField.current;
              (field?.isConnected ? field : cancel.current)?.focus();
            }}
          >
            继续编辑
          </button>
        </div>
      )}
      <div className="modal-actions">
        <button
          type="button"
          disabled={busy || !formChanged}
          onClick={() => {
            setConfig(settings);
            setDraft(originalAsset);
            setLinks(originalLinks);
            setRemoved(false);
            setError('');
            setConfirmClose(false);
          }}
        >
          还原表单
        </button>
        <button ref={cancel} type="button" disabled={busy} onClick={dismiss}>
          取消
        </button>
        <button className="primary" disabled={cannotSave}>
          保存配置
        </button>
      </div>
    </form>
  );
}
