import { selectedTab } from './selected-tab';
import { test, expect } from '@playwright/test';
import { localShell } from '../helpers';

test('keyboard focus remains visible and button transitions respect reduced motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  const settings = page.getByRole('button', { name: '系统配置' });
  await expect(settings).toHaveCSS('transition-duration', '0s');
  await expect(page.getByTestId('terminal').locator('.xterm')).toBeVisible();
  let reachedSettings = false;
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    if (await settings.evaluate((element) => element === document.activeElement)) {
      reachedSettings = true;
      break;
    }
  }
  expect(reachedSettings).toBe(true);
  await expect(settings).toHaveCSS('outline-style', 'solid');
});

test('the app reports an unreadable RPC response without showing raw HTML', async ({ page }) => {
  await page.goto('/');
  const takeover = page.getByRole('button', { name: '接管终端', exact: true });
  await expect(takeover).toBeVisible();
  await page.route('**/api/rpc', (route) =>
    route.fulfill({ status: 502, contentType: 'text/html', body: '<b>proxy detail</b>' }),
  );
  await takeover.click();
  await expect(page.getByRole('alert')).toContainText('本机后台返回异常');
  await expect(page.getByRole('alert')).not.toContainText('proxy detail');
});

for (const [description, response] of [
  ['missing result', { ok: true }],
  ['invalid lease token', { ok: true, result: { lease: { token: 123 } } }],
] as const) {
  test(`takeover with ${description} shows a recoverable error`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/api/rpc', (route) => route.fulfill({ json: response }));
    await page.goto('/');
    const takeover = page.getByRole('button', { name: '接管终端', exact: true });
    await takeover.click();
    await expect(page.getByRole('alert')).toContainText('本机后台返回异常');
    await expect(selectedTab(page).filter({ hasText: /^demo$/ })).toBeVisible();
    await expect(takeover).toBeEnabled();
    expect(errors).toEqual([]);
  });
}

test('slash focuses asset search and Escape clears its query', async ({ page }) => {
  await page.goto('/');
  const search = page.getByLabel('搜索资产');
  await expect(search).toBeVisible();
  await page.locator('body').dispatchEvent('keydown', { key: '/', keyCode: 229 });
  await expect(search).not.toBeFocused();
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await search.fill('no-matching-test-asset');
  await expect(page.getByText('没有匹配的资产。')).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(page.locator('.asset-body').getByText('demo')).toBeVisible();
});

test('initial service outage exposes a retry that resumes the event stream', async ({ page }) => {
  await page.route('**/api/events', (route) => route.abort());
  await page.goto('/');
  await expect(page.getByRole('status')).toHaveText('无法连接本机会话后台。');
  await page.unroute('**/api/events');
  await page.getByRole('button', { name: '重新连接' }).click();
  await expect(selectedTab(page).filter({ hasText: /^demo$/ })).toBeVisible();
});

test('a permanently closed state stream can be restarted after the app loads', async ({
  page,
  request,
}) => {
  const state = await (await request.get('/api/state')).json();
  await page.route('**/api/events', (route) => route.fulfill({ status: 204 }));
  await page.route(
    '**/api/events',
    (route) =>
      route.fulfill({
        contentType: 'text/event-stream',
        body: 'retry: 50\ndata: ' + JSON.stringify(state) + '\n\n',
      }),
    { times: 1 },
  );
  await page.goto('/');
  const heading = selectedTab(page).filter({ hasText: /^demo$/ });
  const status = page.locator('.connection-status');
  await expect(heading).toBeVisible();
  await expect(status).toHaveText('已断开');

  const search = page.getByRole('searchbox', { name: '搜索资产' });
  await search.fill('demo');
  await page.unroute('**/api/events');
  const retry = page.getByRole('button', { name: '重新连接', exact: true });
  await retry.click();
  await expect(status).toHaveText('在线');
  await expect(retry).toBeHidden();
  await expect(heading).toBeVisible();
  await expect(search).toHaveValue('demo');
});

test('existing terminal works without portal login and has no SSH password form', async ({
  page,
  request,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(selectedTab(page).filter({ hasText: /^demo$/ })).toBeVisible();
  await expect(page.getByLabel('命令', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '执行并获取结果' })).toHaveCount(0);
  const response = await request.post('/api/rpc', {
    data: { action: 'subshell_exec', args: { asset: 'demo', command: "printf 'browser-result'" } },
  });
  const operation = (await response.json()).result;
  await page.locator('details.history > summary').filter({ hasText: '最近操作' }).click();
  await page.locator('.history > button').filter({ hasText: 'browser-result' }).click();
  await expect(page.locator('.result small')).toHaveText(operation.id);
  await expect(page.locator('.result pre')).toHaveText('browser-result');
  await expect(page.locator('.result strong')).toContainText('退出码 0');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: '复制操作编号' }).click();
  await expect(page.getByRole('button', { name: '已复制编号' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    await page.locator('.result small').innerText(),
  );
  await expect(page.getByRole('button', { name: '释放', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: /用户名与密码/ })).toHaveCount(0);
  const state = await (await request.get('/api/state')).json();
  expect(state).not.toHaveProperty('credentials');
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  await expect(page.locator('.terminal-title')).toContainText('你已获得输入权');
  await page.locator('.terminal .xterm-screen').click();
  await page.keyboard.type("printf '%s-%s\\n' interactive result");
  await page.keyboard.press('Enter');
  await expect
    .poll(() => page.getByTestId('terminal').textContent())
    .toContain('interactive-result');
  await page.getByRole('button', { name: '释放', exact: true }).click();
  await expect(page.locator('.terminal-title')).toContainText('只读监控');
  await page.reload();
  await expect(selectedTab(page).filter({ hasText: /^demo$/ })).toBeVisible();
  expect(errors).toEqual([]);
});
test('history distinguishes retained Shell state from isolated agent commands', async ({
  page,
  request,
}) => {
  const rpc = async (action: string, args: object = {}) => {
    const response = await request.post('/api/rpc', {
      data: { action, args: { asset: 'demo', ...args }, owner: 'history-test' },
    });
    const body = await response.json();
    expect(body.ok).toBe(true);
    return body.result;
  };
  await page.goto('/');
  await page.locator('details.history > summary').filter({ hasText: '最近操作' }).click();
  const check = async (action: string, args: object, output: string) => {
    const { id } = await rpc(action, args);
    await page.locator('.history > button').filter({ hasText: id }).click();
    await expect(page.locator('.result small')).toHaveText(id);
    await expect(page.locator('.result strong')).toContainText(
      action === 'exec' ? '当前 Shell' : '独立子 Shell',
    );
    await expect(page.locator('.result pre')).toHaveText(output);
  };
  const leaseToken = (await rpc('acquire')).lease.token;
  try {
    await check(
      'exec',
      { leaseToken, command: 'WEB_LOCAL=retained; builtin printf initialized' },
      'initialized',
    );
    await check(
      'exec',
      { leaseToken, command: 'builtin printf "%s" "$WEB_LOCAL"', cwd: '/tmp' },
      'retained',
    );
    await check('exec', { leaseToken, command: 'pwd' }, '/tmp\n');
    await check(
      'subshell_exec',
      { leaseToken, command: 'cd /; printf "%s" "${WEB_LOCAL-unset}"' },
      'unset',
    );
    await check(
      'exec',
      { leaseToken, command: 'builtin printf "%s:%s" "$PWD" "$WEB_LOCAL"' },
      '/tmp:retained',
    );
  } finally {
    await rpc('release', { leaseToken });
  }
  await check('subshell_exec', { command: 'printf auto-lease' }, 'auto-lease');
  await expect(page.locator('.terminal-title')).toContainText('只读监控');
});

test('spectators cannot steal a lease and cross-origin calls are rejected', async ({
  page,
  request,
}) => {
  const response = await request.post('/api/rpc', {
    data: {
      action: 'acquire',
      args: { asset: 'demo', purpose: '查看服务日志' },
      owner: 'test-agent',
    },
  });
  const acquired = await response.json();
  expect(acquired.ok).toBeTruthy();
  await page.goto('/');
  const assetBody = page.locator('.asset-body');
  await expect(assetBody.locator('span + .asset-lease')).toHaveText('查看服务日志 · test-agent');
  await expect(page.getByRole('button', { name: '只读旁观' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '关闭连接' })).toBeDisabled();
  const steal = await request.post('/api/rpc', {
    data: { action: 'takeover', args: { asset: 'demo' } },
  });
  expect((await steal.json()).ok).toBe(false);
  const release = await request.post('/api/rpc', {
    data: { action: 'release', args: { asset: 'demo', leaseToken: acquired.result.lease.token } },
  });
  expect((await release.json()).ok).toBe(true);
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  await expect(assetBody.locator('.asset-lease')).toHaveText('网页用户');
  await expect(page.locator('.terminal-title')).toContainText('你已获得输入权');
  const old = await request.post('/api/rpc', {
    data: {
      action: 'renew',
      args: { asset: 'demo', leaseToken: acquired.result.lease.token },
    },
  });
  expect((await old.json()).error.code).toBe('LEASE_INVALID');
  const blocked = await request.post('/api/rpc', {
    headers: { Origin: 'https://unrelated.example' },
    data: { action: 'list', args: {} },
  });
  expect(blocked.status()).toBe(403);
  await page.getByRole('button', { name: '释放', exact: true }).click();
  await expect(assetBody.locator('.asset-lease')).toHaveCount(0);
});

test('returning to the terminal reconnects after a socket close and a failed renewal', async ({
  page,
}) => {
  let dropConnection: (() => void) | undefined;
  let connections = 0;
  await page.routeWebSocket('**/terminal/demo', (socket) => {
    socket.connectToServer();
    connections++;
    dropConnection = () => socket.close();
  });
  await page.goto('/');
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  await expect(page.locator('.terminal-title')).toContainText('你已获得输入权');
  await expect.poll(() => connections).toBe(1);
  await page.route('**/api/rpc', async (route) => {
    if (route.request().postDataJSON().action === 'renew') await route.abort();
    else await route.continue();
  });
  const renewal = page.waitForEvent('requestfailed', {
    predicate: (request) => request.postDataJSON()?.action === 'renew',
  });
  dropConnection!();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await renewal;
  await expect.poll(() => connections).toBe(2);
  await expect(page.locator('.terminal-title')).toContainText('你已获得输入权');
  await page.locator('.terminal .xterm-screen').click();
  await page.keyboard.insertText("printf '%s%s\\n' reconnect -ok");
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('terminal')).toContainText('reconnect-ok');
  await page.getByRole('button', { name: '释放', exact: true }).click();
});

test('a connected terminal renews its lease while the page timers are paused', async ({
  page,
  request,
}) => {
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await page.goto('/');
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  await expect(page.locator('.terminal-title')).toContainText('你已获得输入权');
  const expiresAt = async () =>
    (await (await request.get('/api/state')).json()).sessions[0].lease?.expiresAt ?? 0;
  const initialExpiry = await expiresAt();
  expect(initialExpiry).toBeGreaterThan(0);
  await expect.poll(expiresAt, { timeout: 7000 }).toBeGreaterThan(initialExpiry + 1000);
  await page.getByRole('button', { name: '释放', exact: true }).click();
});

test('configuration forms add, edit, validate and remove servers without JSON', async ({
  page,
  request,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const original = (await (await request.get('/api/state')).json()).config;
  const open = async () => {
    await page.getByRole('button', { name: '系统配置', exact: true }).click();
  };
  const modal = page.locator('.modal');
  const save = modal.getByRole('button', { name: '保存配置' });
  try {
    await page.goto('/');
    await open();
    await page.getByRole('button', { name: '添加堡垒机', exact: true }).click();
    const bastion = modal.getByRole('group', { name: '堡垒机 2', exact: true });
    await bastion.getByLabel('标识', { exact: true }).fill('second');
    await bastion.getByLabel('显示名称').fill('Second bastion');
    await bastion.getByLabel('主机地址').fill('192.0.2.10');
    await expect(modal.getByRole('group', { name: '服务器', exact: true })).toHaveCount(0);
    await expect(modal.getByLabel('占用时长（秒）')).toBeVisible();
    await save.click();
    await expect(modal).toBeHidden();
    await page.getByRole('button', { name: '添加资产', exact: true }).click();
    const server = modal.getByRole('group', { name: '服务器 2', exact: true });
    await server.getByLabel('服务器名称').fill('new-server');
    await server.getByLabel('IP 地址').fill('192.0.2.20');
    await server.getByLabel('所属堡垒机').selectOption('second');
    await save.click();
    await expect(modal).toBeHidden();
    await expect(page.locator('.assets')).toContainText('new-server');
    await page.reload();
    await page.getByRole('button', { name: '配置 new-server', exact: true }).click();
    await expect(server.getByLabel('IP 地址')).toHaveValue('192.0.2.20');
    await server.getByLabel('服务器名称').fill('demo');
    await expect(save).toBeDisabled();
    await expect(server.getByLabel('服务器名称')).toHaveAccessibleDescription(/已有同名资产/);
    expect((await (await request.get('/api/state')).json()).config.assets[1].name).toBe(
      'new-server',
    );
    await server.getByLabel('服务器名称').fill('edited-server');
    await server.getByLabel('IP 地址').fill('192.0.2.21');
    await server.getByLabel('服务器用户名（可选）').fill('service');
    await save.click();
    await expect(modal).toBeHidden();
    await expect(page.locator('.assets')).toContainText('edited-server');
    await page.getByRole('button', { name: '配置 demo', exact: true }).click();
    await modal
      .getByRole('group', { name: '服务器 1', exact: true })
      .getByLabel('IP 地址')
      .fill('192.0.2.99');
    await save.click();
    await expect(modal).toBeHidden();
    await page.getByRole('button', { name: '配置 demo', exact: true }).click();
    await modal
      .getByRole('group', { name: '服务器 1', exact: true })
      .getByLabel('IP 地址')
      .fill('127.0.0.1');
    await save.click();
    await expect(modal).toBeHidden();
    await page.getByRole('button', { name: '配置 edited-server', exact: true }).click();
    await page.getByRole('button', { name: '删除服务器 2', exact: true }).click();
    await save.click();
    await expect(modal).toBeHidden();
    await open();
    await page.getByRole('button', { name: '删除堡垒机 2', exact: true }).click();
    await save.click();
    await expect(modal).toBeHidden();
    expect((await (await request.get('/api/state')).json()).config).toEqual(original);
    await expect(page.locator('.assets')).not.toContainText('edited-server');
    expect(errors).toEqual([]);
  } finally {
    const current = await (await request.get('/api/state')).json();
    await request
      .post('/api/rpc', {
        data: {
          action: 'config_save',
          args: { config: original, expectedRevision: current.configRevision },
        },
      })
      .catch(() => {});
  }
});

test('Escape during IME composition leaves the asset draft and focus intact', async ({ page }) => {
  await page.goto('/');
  const launcher = page.getByRole('button', { name: '配置 demo', exact: true });
  await launcher.click();
  const modal = page.getByRole('dialog');
  const name = modal.getByLabel('服务器名称');
  await name.fill('草稿');
  await name.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  await name.dispatchEvent('keydown', { key: 'Escape', keyCode: 229 });
  await expect(modal.getByRole('alert')).toHaveCount(0);
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('草稿');

  await name.press('Escape');
  await expect(modal.getByRole('button', { name: '继续编辑' })).toBeFocused();
  await modal.getByRole('button', { name: '不保存', exact: true }).click();
  await expect(modal).toBeHidden();
  await expect(launcher).toBeFocused();
});

test('asset configuration opens beside the asset and prompts before discarding changes', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: '配置 demo', exact: true }).click();
  const modal = page.locator('.modal');
  await expect(modal.getByRole('button', { name: '关闭', exact: true })).toHaveCount(0);
  await modal.getByLabel('IP 地址').fill('192.0.2.55');
  await page.locator('.modal-backdrop').click({ position: { x: 2, y: 2 } });
  await expect(modal).toContainText('配置已修改，是否保存？');
  await modal.getByRole('button', { name: '继续编辑' }).click();
  await expect(modal.getByLabel('IP 地址')).toHaveValue('192.0.2.55');
  await page.locator('.modal-backdrop').click({ position: { x: 2, y: 2 } });
  await modal.getByRole('button', { name: '不保存', exact: true }).click();
  await expect(modal).toBeHidden();
  await page.getByRole('button', { name: '配置 demo', exact: true }).click();
  await modal.getByLabel('IP 地址').fill('192.0.2.56');
  await page.locator('.modal-backdrop').click({ position: { x: 2, y: 2 } });
  await modal.getByRole('button', { name: '保存并关闭' }).click();
  await expect(modal).toBeHidden();
  await page.getByRole('button', { name: '配置 demo', exact: true }).click();
  await expect(modal.getByLabel('IP 地址')).toHaveValue('192.0.2.56');
  await modal.getByLabel('IP 地址').fill('127.0.0.1');
  await modal.getByRole('button', { name: '保存配置' }).click();
  await expect(modal).toBeHidden();
  await page.getByRole('button', { name: '添加资产', exact: true }).click();
  await expect(modal.getByRole('textbox', { name: '服务器名称', exact: true })).toHaveValue('');
  await expect(modal.getByRole('button', { name: /删除服务器/ })).toBeVisible();
  await page.locator('.modal-backdrop').click({ position: { x: 2, y: 2 } });
  await expect(modal).toBeHidden();
});

test('compact header and workspace fill wide and narrow viewports', async ({ page }) => {
  await page.goto('/');
  const header = page.locator('.app-header');
  const settings = header.getByRole('button', { name: '系统配置' });
  await expect(settings).toBeVisible();
  await expect(
    page.locator('aside').getByRole('button', { name: '配置', exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText('连接保留在 tmux 中。', { exact: false })).toHaveCount(0);
  for (const width of [1920, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const workspace = page.locator('.workspace');
    await expect(workspace).toBeVisible();
    const box = await workspace.boundingBox();
    expect(box!.x).toBe(0);
    expect(box!.width).toBe(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    const height = (await header.boundingBox())!.height;
    if (width === 1920) {
      expect(height).toBe(52);
    } else {
      // The brand and actions may occupy two rows, but action labels stay on one line.
      expect(height).toBeGreaterThanOrEqual(52);
      expect(height).toBeLessThanOrEqual(88);
      await expect(settings).toHaveCSS('white-space', 'nowrap');
      await expect(header.getByRole('button', { name: '门户未登录' })).toBeVisible();
    }
  }
});

test('portal status opens the login form without exposing a saved password', async ({ page }) => {
  await page.goto('/');
  const chip = page.locator('header').getByRole('button', { name: '门户未登录' });
  await expect(chip).toBeVisible();
  await chip.click();
  const modal = page.locator('.modal');
  await expect(modal.getByRole('heading', { name: '门户登录' })).toBeVisible();
  await expect(modal.getByLabel('门户用户名')).toHaveValue('tester');
  await expect(modal.getByLabel('门户密码')).toHaveValue('');
  await expect(modal.getByRole('button', { name: '登录门户' })).toBeVisible();
  await expect(modal).toBeFocused();
  // The workspace must stay inert even if an asynchronous action tries to restore focus.
  await page
    .locator('header button')
    .first()
    .evaluate((button: HTMLElement) => button.focus());
  await expect(modal).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(modal.getByRole('button', { name: '关闭', exact: true })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  expect(await modal.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await modal.getByLabel('门户密码').press('Escape');
  await expect(modal).toBeHidden();
  await expect(chip).toBeFocused();
});

test('asset switches control access from the sidebar and the header', async ({ page, request }) => {
  await page.goto('/');
  await page.getByRole('button', { name: '添加资产', exact: true }).click();
  const modal = page.getByRole('dialog');
  await modal.getByLabel('服务器名称').fill('disabled-demo');
  await modal.getByLabel('IP 地址').fill('192.0.2.177');
  await modal.getByRole('button', { name: '保存配置' }).click();
  const card = page.locator('.asset').filter({ hasText: 'disabled-demo' });
  const assetSwitch = card.getByRole('switch', { name: '连接开关 disabled-demo' });
  const allSwitch = page.getByRole('switch', { name: '全部资产连接' });
  const connect = page.getByRole('button', { name: '连接 / 复用' });
  const selection = page.getByRole('checkbox', { name: '选择 disabled-demo' });
  await expect(card.getByText('已停用')).toBeVisible();
  await expect(assetSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(allSwitch).toHaveAttribute('aria-checked', 'false');
  await card.locator('.asset-body').click();
  await expect(selection).toBeDisabled();
  await expect(connect).toBeDisabled();
  await expect(page.getByRole('button', { name: '导入已有连接' })).toBeDisabled();
  const state = await (await request.get('/api/state')).json();
  expect(
    state.config.assets.find((asset: { name: string }) => asset.name === 'disabled-demo').enabled,
  ).toBe(false);
  await allSwitch.click();
  await expect(allSwitch).toHaveAttribute('aria-checked', 'true');
  await expect(assetSwitch).toHaveAttribute('aria-checked', 'true');
  await expect(selection).toBeEnabled();
  await expect(connect).toBeEnabled();
  await connect.click();
  await expect(modal.getByRole('heading', { name: '门户登录' })).toBeVisible();
  await modal.getByRole('button', { name: '关闭', exact: true }).click();
  await assetSwitch.click();
  await expect(assetSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(allSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(selection).toBeDisabled();
  await expect(connect).toBeDisabled();
  const disabled = await (await request.get('/api/state')).json();
  expect(
    disabled.config.assets.find((asset: { name: string }) => asset.name === 'disabled-demo')
      .enabled,
  ).toBe(false);
});

test('asset filters and script monitor follow the selected terminal', async ({ page, request }) => {
  await page.goto('/');
  const search = page.getByRole('searchbox', { name: '搜索资产' });
  await search.fill('DEMO');
  const card = page.locator('.asset').filter({ hasText: 'demo' }).first();
  await expect(card).toBeVisible();
  await expect(card.locator('.asset-body')).toHaveAttribute('aria-current', 'true');
  await search.fill('127.0.0.1');
  await page.getByRole('checkbox', { name: '选择 demo', exact: true }).check();
  await search.fill('no-such-asset');
  await expect(page.getByRole('button', { name: '串行登录 (0)' })).toBeDisabled();
  await expect(page.getByText('另有 1 个已选资产被筛选隐藏，不会加入本批。')).toBeVisible();
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(page.getByRole('button', { name: '串行登录 (1)' })).toBeEnabled();
  await page.getByRole('button', { name: '占用中', exact: true }).click();
  await expect(page.locator('.asset')).toHaveCount(0);
  const command = "name='demo'\nprintf '%s' \"$name\"";
  const result = await request.post('/api/rpc', {
    data: { action: 'subshell_exec', args: { asset: 'demo', command } },
  });
  expect((await result.json()).result.output).toBe('demo');
  const preview = page.locator('.last-script');
  await expect(preview.locator('summary')).toContainText('独立子 Shell · 2 行 · 已完成 · 退出码 0');
  await preview.locator('summary').click();
  await expect(preview.locator('pre')).toHaveText(command);
  const history = page.locator('details.history').filter({ hasText: '最近操作' }).first();
  await history.locator('summary').click();
  const historySearch = history.getByRole('searchbox', { name: '筛选最近操作' });
  await historySearch.fill('not-present-999');
  await expect(history.getByText('没有匹配的操作。')).toBeVisible();
  await historySearch.fill('NAME=');
  await expect(history.getByRole('button').filter({ hasText: 'name=' })).toBeVisible();
});

test('system limit and switching between two real terminals preserve read-only access', async ({
  page,
  request,
}) => {
  const extra = await localShell('logs');
  const key = 'demo~logs';
  const rpc = async (action: string, args: object) =>
    (await request.post('/api/rpc', { data: { action, args, owner: 'monitor-test' } })).json();
  const config = (await (await request.get('/api/state')).json()).config;
  let leaseToken;
  try {
    await page.goto('/');
    await page.getByRole('button', { name: '系统配置', exact: true }).click();
    const limit = page.getByLabel('每个资产的 SSH 并行上限');
    await expect(limit).toHaveValue('3');
    await limit.fill('2');
    await page.getByRole('button', { name: '保存配置' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    expect(
      (await rpc('import', { asset: key, socket: extra.socket, name: 'fixture' })).ok,
    ).toBeTruthy();
    const claim = await rpc('acquire', { asset: key, purpose: '检查日志' });
    leaseToken = claim.result.lease.token;
    const job = await rpc('exec', {
      asset: key,
      leaseToken,
      command: 'echo logs_visible; sleep 2',
      waitMs: 0,
    });
    expect(job.result.status).toBe('running');
    const panel = page.locator('.connections');
    const occupancy = page.locator('.occupancy');
    await expect(occupancy).toContainText('SSH 2/2');
    await expect(occupancy).toContainText('1 执行中');
    await expect(panel.getByRole('button', { name: /新建 SSH/ })).toBeDisabled();
    await panel.locator('[title="demo~logs"]').click();
    await expect(selectedTab(page)).toHaveText(key);
    await expect(occupancy).toContainText('检查日志');
    await expect(page.getByTestId('terminal')).toContainText('logs_visible');
    await expect(page.getByRole('button', { name: '只读旁观' })).toBeDisabled();
    await panel.locator('button[title="demo"]').click();
    await expect(selectedTab(page)).toHaveText('demo');
    await expect(page.getByRole('button', { name: '接管终端', exact: true })).toBeEnabled();
    await expect(page.getByTestId('terminal')).not.toContainText('logs_visible');
    await rpc('operation_wait', { operationId: job.result.id, leaseToken, waitMs: 4000 });
    expect((await rpc('release', { asset: key, leaseToken })).ok).toBe(true);
    leaseToken = undefined;
    await panel.locator('[title="demo~logs"]').click();
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('button', { name: '关闭连接' }).click();
    await expect(occupancy).toContainText('SSH 1/2');
    await expect(selectedTab(page)).toHaveText('demo');
  } finally {
    if (leaseToken) await rpc('release', { asset: key, leaseToken });
    await rpc('close', { asset: key });
    const current = await (await request.get('/api/state')).json();
    expect(
      (await rpc('config_save', { config, expectedRevision: current.configRevision })).ok,
    ).toBe(true);
    await extra.cleanup();
  }
});

test('takeover shows remote directories and file counts beside the terminal', async ({
  page,
  request,
}) => {
  const state = await (await request.get('/api/state')).json();
  state.portal[state.config.assets[0].bastion] = {
    status: 'logged_in',
    url: 'https://portal.example.test',
  };
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  await page.route('**/api/files', (route) => {
    const { action, remotePath } = JSON.parse(
      decodeURIComponent(route.request().headers()['x-file-request']),
    );
    if (action === 'list' && remotePath === '/bad')
      return route.fulfill({
        status: 502,
        contentType: 'text/html',
        body: '<strong>proxy detail</strong>',
      });
    const folder = { type: 'directory', name: 'logs', path: '/logs', size: 0, mtime: 0 };
    const file = { type: 'file', name: 'demo.txt', path: '/logs/demo.txt', size: 1536, mtime: 0 };
    const part = (n: number) => ({ ...file, name: 'part' + n, path: '/logs/part' + n });
    return route.fulfill({
      json:
        action === 'list'
          ? remotePath === undefined
            ? { remotePath: '/', entries: [folder] }
            : remotePath === '/'
              ? [folder]
              : [part(10), file, part(2)]
          : [],
    });
  });
  await page.goto('/');
  const panel = page.getByLabel('SFTP 文件');
  await expect(panel).toBeHidden();
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  try {
    await expect(panel).toContainText('1 个目录');
    await panel.getByLabel('远程目录').fill('/bad');
    await panel.getByRole('button', { name: '打开', exact: true }).click();
    await expect(panel.getByRole('alert')).toHaveText('文件操作失败，请检查连接后重试。');
    await expect(panel.getByTitle('logs', { exact: true })).toBeVisible();
    await panel.getByLabel('远程目录').fill('/logs');
    await panel.getByRole('button', { name: '打开', exact: true }).click();
    await expect(panel).toContainText('3 个文件');
    await expect(panel.locator('.file-list > div > :first-child')).toHaveText([
      /demo\.txt/,
      /part2/,
      /part10/,
    ]);
    await expect(panel.locator('.file-list > div').first()).toContainText('1.5 KiB');
    await expect(panel.getByLabel('下载 demo.txt')).toBeVisible();
    const filter = panel.getByLabel('文件类型');
    await filter.selectOption('directory');
    await expect(panel.getByText('没有匹配的文件或目录')).toBeVisible();
    await expect(panel.getByLabel('下载 demo.txt')).toHaveCount(0);
    await filter.selectOption('file');
    await expect(panel.getByLabel('下载 demo.txt')).toBeVisible();
    await expect(panel.getByText('匹配 3 项', { exact: false })).toBeVisible();
    await panel.getByTitle('上级目录').click();
    await expect(filter).toHaveValue('all');
    await expect(panel).toContainText('1 个目录');
  } finally {
    await page.getByRole('button', { name: '释放', exact: true }).click();
  }
  await expect(panel).toBeHidden();
});

test('the unconfigured workspace explains the next step', async ({ page, request }) => {
  const state = await (await request.get('/api/state')).json();
  state.config.assets = [];
  state.sessions = [];
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  await page.goto('/');
  await expect(page.getByText('还没有资产。', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '添加资产' })).toBeEnabled();
  await expect(page.getByRole('button', { name: '连接 / 复用' })).toBeDisabled();
});

test('a malformed snapshot does not erase the last usable workspace', async ({ page, request }) => {
  const state = await (await request.get('/api/state')).json();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\ndata: {invalid\n\n',
    }),
  );
  await page.goto('/');
  await expect(selectedTab(page).filter({ hasText: /^demo$/ })).toBeVisible();
  await expect(page.getByRole('button', { name: '重新连接' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a silent initial state stream offers recovery', async ({ page }) => {
  await page.addInitScript(() => {
    window.EventSource = class {} as typeof EventSource;
    window.EventSource.prototype.close = () => {};
  });
  await page.clock.install();
  await page.goto('/');
  await expect(page.getByText('正在连接本机会话后台…')).toBeVisible();
  await page.clock.fastForward(8100);
  await expect(page.getByRole('button', { name: '重新连接' })).toBeVisible();
});

test('assets remain selectable when the snapshot has no session rows', async ({
  page,
  request,
}) => {
  const state = await (await request.get('/api/state')).json();
  state.sessions = [];
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  await page.goto('/');
  await expect(page.locator('.asset-body').getByText('demo', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '连接 / 复用' })).toBeEnabled();
});

test('signed-out SFTP makes no file requests while showing the login step', async ({ page }) => {
  const fileRequests: string[] = [];
  await page.route('**/api/files', (route) => {
    fileRequests.push(route.request().url());
    return route.fulfill({ json: [] });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  try {
    await expect(page.getByRole('button', { name: '登录门户以连接 SFTP' })).toBeVisible();
    await page.clock.install();
    await page.clock.fastForward(2500);
    expect(fileRequests).toEqual([]);
  } finally {
    await page.getByRole('button', { name: '释放', exact: true }).click();
  }
});

test('SFTP does not overlap slow polls or repeat a directory submission', async ({
  page,
  request,
}) => {
  const state = await (await request.get('/api/state')).json();
  state.portal[state.config.assets[0].bastion] = {
    status: 'logged_in',
    url: 'https://portal.example.test',
  };
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  let statusCalls = 0;
  let listCalls = 0;
  let releasePoll!: () => void;
  const held = new Promise<void>((resolve) => {
    releasePoll = resolve;
  });
  await page.route('**/api/files', async (route) => {
    const { action, remotePath } = JSON.parse(
      decodeURIComponent(route.request().headers()['x-file-request']),
    );
    if (action === 'status') {
      statusCalls++;
      await held;
      return route.fulfill({ status: 502, contentType: 'text/html', body: '<b>gateway</b>' });
    }
    if (action === 'list' && remotePath === undefined)
      return route.fulfill({ json: { remotePath: '/', entries: [] } });
    if (remotePath === '/only-once') listCalls++;
    return route.fulfill({ json: [] });
  });
  await page.goto('/');
  await page.clock.install();
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  try {
    const panel = page.getByLabel('SFTP 文件');
    await expect.poll(() => statusCalls).toBe(1);
    await expect(panel.getByText('空目录', { exact: true })).toBeVisible();
    await page.clock.fastForward(6000);
    expect(statusCalls).toBe(1);
    await panel.getByLabel('远程目录').fill('/only-once');
    await panel.locator('form').evaluate((form: HTMLFormElement) => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await expect(panel.getByText('空目录', { exact: true })).toBeVisible();
    expect(listCalls).toBe(1);
    releasePoll();
    await expect(panel.getByText('暂时无法确认编辑同步状态。')).toBeVisible();
    await expect(panel.getByRole('alert')).toHaveCount(0);
    await expect(panel.getByText('空目录', { exact: true })).toBeVisible();
  } finally {
    releasePoll();
    await page.getByRole('button', { name: '释放', exact: true }).click();
  }
});
