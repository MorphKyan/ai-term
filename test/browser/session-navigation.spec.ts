import { test, expect } from '@playwright/test';

for (const navigation of ['stay', 'switch', 'return'] as const) {
  test(`pending new SSH respects session navigation: ${navigation}`, async ({ page }) => {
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
      sessions: ['demo', 'demo~other'].map((asset) => ({
        asset,
        ip,
        status: 'ready',
        connected: true,
      })),
      operations: [],
      batches: [],
      portal: { fixture: { status: 'logged_in', url: 'https://example.invalid' } },
      portalCredentials: {},
    };
    await page.routeWebSocket(/.*/, () => {});
    await page.route('**/api/events', (route) =>
      route.fulfill({
        contentType: 'text/event-stream',
        body: 'data: ' + JSON.stringify(state) + '\n\n',
      }),
    );
    const pending = Promise.withResolvers<void>();
    await page.route('**/api/rpc', async (route) => {
      await pending.promise;
      await route.fulfill({ json: { ok: true } });
    });
    await page.goto('/?asset=demo');
    const create = page.getByRole('button', { name: /新建 SSH/ });
    const request = page.waitForRequest('**/api/rpc');
    await create.click();
    const { action, args } = (await request).postDataJSON();
    expect(action).toBe('connect');
    expect(args.asset).toMatch(/^demo~[0-9a-f]{8}$/);
    if (navigation !== 'stay')
      await page.locator('.connections button[title="demo~other"]').click();
    if (navigation === 'return') await page.getByRole('button', { name: '返回默认连接' }).click();
    pending.resolve();
    await expect(create).toBeEnabled();
    const expected =
      navigation === 'stay' ? args.asset : navigation === 'switch' ? 'demo~other' : 'demo';
    await expect(page.locator('h1')).toHaveText(expected);
    await expect(page).toHaveURL((url) => url.searchParams.get('asset') === expected);
  });
}
