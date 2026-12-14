import { test, expect } from '@playwright/test';

test('narrow workspace keeps portal status, path and keyboard focus usable', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const ip = '192.0.2.1';
  const state = {
    config: {
      bastions: [{ id: 'fixture', name: 'Fixture', host: ip }],
      assets: [{ name: 'demo', ip, bastion: 'fixture' }],
      leaseSeconds: 300,
      maxSshConnections: 4,
      port: 8766,
    },
    configRevision: '0'.repeat(64),
    sessions: [{ asset: 'demo', ip, status: 'ready', connected: true }],
    operations: [],
    batches: [],
    portal: { fixture: { status: 'logged_in', url: 'https://portal.example.test' } },
    portalCredentials: {},
  };
  await page.routeWebSocket(/.*/, (ws) => ws.onMessage(() => {}));
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  await page.route('**/api/rpc', (route) =>
    route.fulfill({ json: { ok: true, result: { lease: { token: 'mock-only' } } } }),
  );
  await page.route('**/api/files', (route) => {
    const { action } = JSON.parse(decodeURIComponent(route.request().headers()['x-file-request']));
    const entries = [
      { name: 'example.txt', path: '/home/demo/example.txt', type: 'file', size: 42, mtime: 0 },
    ];
    return route.fulfill({ json: action === 'list' ? { remotePath: '/home/demo', entries } : [] });
  });
  await page.goto('/?asset=demo');

  await expect(page.getByRole('button', { name: '门户已登录' })).toBeVisible();
  const settings = page.getByRole('button', { name: '系统配置' });
  await expect(settings).toHaveCSS('white-space', 'nowrap');
  await page.getByRole('button', { name: '接管终端', exact: true }).click();

  const path = page.getByRole('textbox', { name: '远程目录' });
  await expect(path).toHaveValue('/home/demo');
  expect((await path.boundingBox())?.width).toBeGreaterThanOrEqual(96);
  await path.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(path).toBeFocused();
  await expect(path).toHaveCSS('outline-color', 'rgb(23, 102, 93)');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

  const sort = await page.getByLabel('文件排序').boundingBox();
  const type = await page.getByLabel('文件类型').boundingBox();
  expect(sort?.y).toBe(type?.y);
  expect(sort?.height).toBe(32);
  expect(type?.height).toBe(32);
});
