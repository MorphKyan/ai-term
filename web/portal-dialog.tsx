import { useLayoutEffect, useRef, useState } from 'react';
import { ToolError, portalCodePattern, type Bastion, type PortalState } from '../src/shared';
import { call } from './rpc';
import { isPortalState } from './snapshot';

// A configuration refresh may reuse a bastion ID for a different login destination.
export function portalTargetKey(bastion: Bastion, portal?: PortalState) {
  return JSON.stringify([
    bastion.id,
    bastion.host,
    bastion.portalUrl,
    bastion.username,
    portal?.url,
  ]);
}

export function portalDraftKey(bastion: Bastion, portal?: PortalState) {
  return JSON.stringify([portalTargetKey(bastion, portal), portal?.username ?? bastion.username]);
}

type ActivePortal = { readonly current: string | undefined };

// A snapshot may arrive before the RPC. Allow the expected account transition
// (login or logout), but never apply a late response to a replacement target.
export async function portalReply(
  active: ActivePortal,
  bastion: Bastion,
  portal: PortalState | undefined,
  expectedUsername: string | undefined,
  request: Promise<unknown>,
) {
  const initial = portalDraftKey(bastion, portal);
  const expected = portalDraftKey(bastion, portal && { ...portal, username: expectedUsername });
  const current = () => active.current === initial || active.current === expected;
  try {
    const result = await request;
    if (!current()) return;
    if (!isPortalState(result)) throw new Error('无法确认门户状态，请刷新后核对。');
    return result;
  } catch (error) {
    if (current()) throw error;
  }
}

interface PortalProps {
  bastion: Bastion;
  portal?: PortalState;
  saved: boolean;
  busy: boolean;
  perform: <T>(fn: () => Promise<T>, report?: (message: string) => void) => Promise<T | undefined>;
  close: () => void;
  notice: (message: string) => void;
}

export function PortalDialog(props: PortalProps) {
  // Keep account transitions within one dialog, never across a close and reopen.
  const key = portalDraftKey(props.bastion, props.portal);
  const active = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    active.current = key;
    return () => {
      active.current = undefined;
    };
  }, [key]);
  const [failure, setFailure] = useState('');
  useLayoutEffect(() => setFailure(''), [key, props.portal?.status]);
  return (
    <>
      <PortalForm
        key={key}
        activePortal={active}
        {...props}
        perform={(request) => {
          setFailure('');
          return props.perform(request, setFailure);
        }}
      />
      {failure && (
        <div className="notice" role="alert">
          {failure}
        </div>
      )}
    </>
  );
}

function PortalForm({
  activePortal,
  bastion,
  portal,
  saved,
  busy,
  perform,
  close,
  notice,
}: PortalProps & { activePortal: ActivePortal }) {
  const [username, setUsername] = useState(portal?.username ?? bastion.username ?? '');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const codeInput = useRef<HTMLInputElement>(null);
  const trimmedCode = code.trim();
  const validCode = portalCodePattern.test(trimmedCode);
  const showCodeError = code.length > 0 && !validCode;
  const [remember, setRemember] = useState(saved);

  const canLogin = !busy && !!username.trim() && (saved || !!password.trim());

  function reply(account: string | undefined, request: Promise<unknown>) {
    return portalReply(activePortal, bastion, portal, account, request);
  }

  async function authenticate(request: () => Promise<PortalState | undefined>) {
    const result = await perform(request);
    if (result?.status === 'logged_in') {
      close();
      notice('门户已登录。');
    }
    return result;
  }

  async function login() {
    if (!canLogin) return;
    const result = await authenticate(() =>
      reply(
        username.trim(),
        call('portal_login', {
          bastion: bastion.id,
          username,
          password: password || undefined,
          remember,
        }),
      ),
    );
    if (result) setPassword('');
  }

  function submitCode() {
    if (busy || !validCode) return;
    return authenticate(async () => {
      try {
        return await reply(
          portal?.username,
          call('portal_code', { bastion: bastion.id, code: trimmedCode }),
        );
      } catch (error) {
        if (error instanceof ToolError && error.code === 'PORTAL_CODE_FAILED') {
          // Disabling the clicked submit button can leave focus outside the dialog.
          const input = codeInput.current;
          if (input?.value === code && document.activeElement === document.body) input.focus();
          setCode((current) => (current === code ? '' : current));
        }
        throw error;
      }
    });
  }

  function logout(dismiss: boolean) {
    return perform(async () => {
      const result = await reply(undefined, call('portal_logout', { bastion: bastion.id }));
      if (!result) return;
      setCode('');
      if (dismiss) close();
    });
  }

  return (
    <div className="portal-panel">
      <p>
        {bastion.name} · {portal?.url ?? bastion.host}
      </p>
      {portal?.status === 'logged_in' ? (
        <>
          <p className="portal-hint">
            门户已登录{portal.username ? `：${portal.username}` : ''}。SSH 和 SFTP
            会复用此会话，不需要再次输入验证码。
          </p>
          <div className="modal-actions">
            <button className="primary" disabled={busy} onClick={() => void logout(true)}>
              退出门户
            </button>
          </div>
        </>
      ) : portal?.status === 'awaiting_code' ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submitCode();
          }}
        >
          <p className="portal-hint" id="portal-code-hint">
            {portal.username && (
              <>
                门户账号：<bdi>{portal.username}</bdi>。若账号不对，请点击重新登录。{' '}
              </>
            )}
            {portal.message}
          </p>
          <label>
            短信验证码
            <input
              ref={codeInput}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              aria-invalid={showCodeError}
              aria-describedby={
                showCodeError ? 'portal-code-hint portal-code-error' : 'portal-code-hint'
              }
              autoCapitalize="none"
              spellCheck={false}
              autoComplete="one-time-code"
              placeholder="请输入手机收到的验证码"
              required
            />
          </label>
          {showCodeError && (
            <p className="portal-message" id="portal-code-error" role="status">
              请输入 3 至 32 位验证码，只能包含英文字母、数字和短横线。首尾空格会自动去除。
            </p>
          )}
          <div className="modal-actions">
            <button type="button" disabled={busy} onClick={() => void logout(false)}>
              重新登录
            </button>
            <button className="primary" disabled={busy || !validCode}>
              提交验证码
            </button>
          </div>
        </form>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void login();
          }}
        >
          <label>
            门户用户名
            <input
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              required
            />
          </label>
          <label>
            门户密码
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              required={!saved}
              placeholder={saved ? '已记住；留空使用已保存密码' : '输入门户密码'}
            />
          </label>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => setRemember(event.target.checked)}
            />
            记住密码（保存在本机私有文件）
          </label>
          <div className="modal-actions">
            <button className="primary" disabled={!canLogin}>
              登录门户
            </button>
          </div>
        </form>
      )}
      {portal?.message && portal.status !== 'awaiting_code' && (
        <p className="portal-message">{portal.message}</p>
      )}
    </div>
  );
}
