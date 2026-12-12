import { test, expect, type Page, type APIRequestContext } from '@playwright/test';

async function fixture(page: Page, request: APIRequestContext) {
  const state = await (await request.get('/api/state')).json();
  state.config.assets = [
    state.config.assets[0],
    { ...state.config.assets[0], name: 'staging', ip: '192.0.2.10', enabled: false },
  ];
  state.sessions = [
    { asset: 'demo', status: 'ready', connected: true },
    { asset: 'staging', status: 'disconnected' },
  ];
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  return state;
}

test('new asset defaults to disabled but can explicitly opt into connections', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '添加资产' }).click();
  const enabled = page.getByRole('checkbox', { name: '允许建立新连接' });
  await expect(enabled).not.toBeChecked();
  await enabled.check();
  await expect(enabled).toBeChecked();
});
