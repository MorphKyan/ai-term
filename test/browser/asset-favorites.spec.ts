import { expect, test } from '@playwright/test';

test('asset favorites survive edits from another open tab', async ({ page, context }) => {
  const assets = ['alpha', 'beta'].map((name, index) => ({
    name,
    ip: '192.0.2.' + (10 + index),
    bastion: 'fixture',
  }));
  const state = {
    config: {
      bastions: [{ id: 'fixture', name: 'Fixture', host: '192.0.2.1' }],
      assets,
      leaseSeconds: 300,
      maxSshConnections: 4,
      port: 8766,
    },
    configRevision: '0'.repeat(64),
    sessions: assets.map(({ name, ip }) => ({ asset: name, ip, status: 'disconnected' })),
    operations: [],
    batches: [],
    portal: {},
    portalCredentials: {},
  };
  await context.routeWebSocket(/.*/, () => {});
  await context.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  await context.route('**/api/state', (route) => route.fulfill({ json: state }));
  const other = await context.newPage();
  await Promise.all([page.goto('/'), other.goto('/')]);
  const alpha = page.getByRole('button', { name: '收藏 alpha' });
  const beta = other.getByRole('button', { name: '收藏 beta' });
  await expect(beta).toBeVisible();
  await alpha.click();
  await beta.click();
  await page.reload();
  await expect(alpha).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: '收藏 beta' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.getByRole('button', { name: '只看收藏' }).click();
  await beta.click();
  await expect(page.locator('.asset-body strong')).toHaveText(['alpha']);
  await expect(other.getByRole('button', { name: '收藏 alpha' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});
