import { test, expect, type Page } from '@playwright/test';

async function workspace(page: Page, status = 'ready') {
  const ip = '192.0.2.1';
  const calls: string[] = [];
  const state = {
    config: {
      bastions: [{ id: 'fixture', name: 'Fixture', host: ip }],
      assets: ['demo', 'other', 'idle'].map((name) => ({ name, ip, bastion: 'fixture' })),
      leaseSeconds: 300,
      maxSshConnections: 4,
      port: 8766,
    },
    configRevision: '0'.repeat(64),
    sessions: ['demo', 'demo~logs', 'other', 'other~logs', 'idle'].map((asset) => ({
      asset,
      ip,
      status: asset === 'idle' ? 'disconnected' : status,
      connected: asset !== 'idle',
    })),
    operations: [],
    batches: [],
    portal: { fixture: { status: 'logged_in', url: 'https://example.invalid' } },
    portalCredentials: {},
  };
  await page.routeWebSocket(/.*/, (ws) => {
    const asset = decodeURIComponent(new URL(ws.url()).pathname.split('/').at(-1)!);
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'input') calls.push([asset, msg.leaseToken, msg.text].join(':'));
    });
  });
  await page.route('**/api/files', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'retry: 300\ndata: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  await page.route('**/api/rpc', (route) => {
    const { action, args } = route.request().postDataJSON();
    calls.push(action + ':' + args.asset);
    if (action === 'connect' && !state.sessions.some((s) => s.asset === args.asset))
      state.sessions.push({ asset: args.asset, ip, status: 'ready', connected: true });
    if (action === 'close') state.sessions = state.sessions.filter((s) => s.asset !== args.asset);
    return route.fulfill({
      json: { ok: true, result: { lease: { token: 'token-' + args.asset } } },
    });
  });
  await page.goto('/?asset=demo');
  return calls;
}

test('连接 reuses the selected session after the target closes without offering import', async ({
  page,
}) => {
  const calls = await workspace(page, 'target_closed');
  const connect = page.getByRole('button', { name: '连接', exact: true });
  await expect(connect).toBeEnabled();
  await expect(page.getByRole('button', { name: '导入已有连接' })).toHaveCount(0);
  await connect.click();
  await expect.poll(() => calls).toEqual(['connect:demo']);
});

test('SSH tabs follow the asset despite identical IPs and suffixes', async ({ page }) => {
  const calls = await workspace(page);
  const tabs = page.locator('.connection-list button');
  const active = page.locator('.connection-list button[aria-pressed=true]');
  const select = (name: string) => page.locator('.asset-body').getByText(name, { exact: true });
  await expect(tabs.locator('strong')).toHaveText(['手动连接 1', 'logs']);
  await select('other').click();
  await expect(tabs.locator('strong')).toHaveText(['手动连接 2', 'logs']);
  await tabs.nth(1).click();
  await expect(active).toHaveAttribute('title', 'other~logs');
  await select('idle').click();
  await expect(tabs).toHaveCount(1);
  await expect(active).toHaveAttribute('title', 'idle');
  await expect(active).toContainText('未连接');
  await expect(page.locator('.toolbar .danger')).toBeDisabled();
  await select('demo').click();
  await expect(tabs.locator('strong')).toHaveText(['手动连接 1', 'logs']);
  await tabs.nth(1).click();
  await expect(active).toHaveAttribute('title', 'demo~logs');
  expect(calls).toEqual([]);
});

test('closing the last SSH tab stays on the same asset', async ({ page }) => {
  const calls = await workspace(page);
  const tabs = page.locator('.connection-list button');
  const close = page.locator('.toolbar .danger');
  page.on('dialog', (dialog) => dialog.accept());
  await expect(tabs).toHaveCount(2);
  await close.click();
  await expect(tabs).toHaveCount(1);
  await expect(tabs).toHaveAttribute('title', 'demo~logs');
  await close.click();
  await expect(tabs.locator('strong')).toHaveText(['手动连接 1']);
  await expect(tabs).toHaveAttribute('title', 'demo');
  await expect(tabs).toContainText('未连接');
  await expect(close).toBeDisabled();
  expect(calls).toEqual(['close:demo', 'close:demo~logs']);
});

test('SSH tabs create and close only the new sibling', async ({ page }) => {
  const calls = await workspace(page);
  const tabs = page.locator('.connection-list button');
  const active = page.locator('.connection-list button[aria-pressed=true]');
  await expect(tabs).toHaveCount(2);
  await expect(page.locator('.occupancy small')).toHaveText('SSH 2/4 · 0 执行中');
  await tabs.nth(1).click();
  await expect(active).toHaveAttribute('title', 'demo~logs');
  await page.getByRole('button', { name: '新建 SSH' }).click();
  await expect(active).toHaveAttribute('title', /^demo~[a-f0-9]{8}$/);
  const created = await active.getAttribute('title');
  await expect(active.locator('strong')).toHaveText(created!.split('~')[1]);
  await expect(page.locator('.toolbar .danger')).toBeEnabled({ timeout: 7000 });
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('.toolbar .danger').click();
  await expect(active).toHaveAttribute('title', 'demo');
  await expect(tabs).toHaveCount(2, { timeout: 7000 });
  expect(calls).toEqual(['connect:' + created, 'close:' + created]);
});

test('asset details span the action columns on desktop and mobile', async ({ page }) => {
  await workspace(page);
  const card = page.locator('.asset.active');
  await expect(card.locator('strong')).toHaveText('demo');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const boxes = await card.evaluate((el) => {
      const rect = (s: string) => {
        const { top, left, bottom, right } = el.querySelector(s)!.getBoundingClientRect();
        return { top, left, bottom, right };
      };
      return {
        name: rect('strong'),
        controls: [rect('.asset-switch'), rect('.favorite'), rect('button:last-child')],
        account: rect('.asset-body span'),
        status: rect('.asset-body small:last-child'),
      };
    });
    const { name, controls, account, status } = boxes;
    for (const control of controls) {
      expect(control.top).toBeCloseTo(name.top);
      expect(control.left).toBeGreaterThanOrEqual(name.right);
      expect(control.bottom).toBeLessThanOrEqual(account.top);
    }
    expect(status.top).toBeGreaterThanOrEqual(account.bottom);
    for (const row of [account, status]) {
      expect(row.left).toBeCloseTo(name.left);
      expect(row.right).toBeCloseTo(controls[2].right);
    }
  }
});

test('SSH input and settings remain scoped to their intended targets', async ({ page }) => {
  const calls = await workspace(page);
  const terminal = page.getByTestId('terminal');
  const takeover = page.getByRole('button', { name: '接管终端' });
  await expect(page.getByText('执行命令并返回结果')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^(中断|确认终端可复用)$/ })).toHaveCount(0);
  await expect(page.getByLabel('终端字号')).toHaveCount(0);
  await page.getByRole('button', { name: '系统配置' }).click();
  await page.getByLabel('终端字号').selectOption('17');
  await page.keyboard.press('Escape');
  await takeover.click();
  await terminal.click();
  await page.keyboard.press('a');
  await expect.poll(() => calls).toContain('demo:token-demo:a');
  await page.locator('button[title="demo~logs"]').click();
  await expect(terminal).toHaveAttribute('data-font-size', '17');
  await expect(page.getByRole('button', { name: '释放', exact: true })).toBeDisabled();
  await takeover.click();
  await terminal.click();
  await page.keyboard.press('b');
  await expect.poll(() => calls).toContain('demo~logs:token-demo~logs:b');
  await page.locator('button[title="demo"]').click();
  await terminal.click();
  await page.keyboard.press('c');
  await expect.poll(() => calls).toContain('demo:token-demo:c');
  expect(calls.filter((c) => c.includes('token-'))).toEqual([
    'demo:token-demo:a',
    'demo~logs:token-demo~logs:b',
    'demo:token-demo:c',
  ]);
});
