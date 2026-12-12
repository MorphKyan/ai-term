import { test, expect, type Page, type APIRequestContext } from '@playwright/test';

async function fixture(page: Page, request: APIRequestContext) {
  const state = await (await request.get('/api/state')).json();
  state.config.assets = [
    state.config.assets[0],
    { ...state.config.assets[0], name: 'staging', ip: '192.0.2.10', enabled: false },
  ];
  state.sessions = [
    { asset: 'demo', ip: '127.0.0.1', status: 'ready', connected: true },
    { asset: 'staging', ip: '192.0.2.10', status: 'disconnected' },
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

test('a bastion with configured assets cannot be deleted accidentally', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '系统配置' }).click();
  await expect(page.getByRole('button', { name: '删除堡垒机 1' })).toBeDisabled();
  await expect(page.getByText('请先调整关联资产：demo、staging')).toBeVisible();
});

test('undo restores the edited asset draft rather than its older values', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  await page.getByLabel('IP 地址').fill('192.0.2.99');
  await page.getByRole('button', { name: '删除服务器 2' }).click();
  await expect(page.getByText('待删除：staging', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '撤销删除' }).click();
  await expect(page.getByLabel('IP 地址')).toHaveValue('192.0.2.99');
  await page.getByRole('button', { name: '还原表单' }).click();
  await expect(page.getByLabel('IP 地址')).toHaveValue('192.0.2.10');
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('duplicate name feedback appears before save and clears after editing', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  const name = page.getByLabel('服务器名称');
  await name.fill('demo');
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('已有同名资产，请改用不同的名称。')).toBeVisible();
  await name.fill('staging-2');
  await expect(name).not.toHaveAttribute('aria-invalid', 'true');
});

test('the visible cancel button still protects unsaved configuration', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  await page.getByLabel('IP 地址').fill('192.0.2.9');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByText('配置已修改，是否保存？')).toBeVisible();
  await expect(page.getByRole('button', { name: '继续编辑' })).toBeFocused();
  await page.getByRole('button', { name: '继续编辑' }).click();
  await expect(page.getByLabel('IP 地址')).toHaveValue('192.0.2.9');
});

test('saving a different port reports a pending restart without restarting', async ({
  page,
  request,
}) => {
  const state = await fixture(page, request);
  const actions: string[] = [];
  await page.route('**/api/rpc', (route) => {
    const { action, args } = route.request().postDataJSON();
    actions.push(action);
    state.config = args.config;
    return route.fulfill({ json: { ok: true, result: state.config } });
  });
  await page.route('**/api/state', (route) => route.fulfill({ json: state }));
  await page.goto('/');
  await page.getByRole('button', { name: '系统配置' }).click();
  await page.getByLabel('网页端口').fill('9088');
  await page.getByRole('button', { name: '保存配置' }).click();
  await expect(page.getByText('新端口 9088 已保存，重启后台后才会生效。')).toBeVisible();
  expect(actions).toEqual(['config_save']);
});

test('a failed refresh after a confirmed config save never asks for another save', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  let saves = 0;
  await page.route('**/api/rpc', (route) => {
    saves++;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/state', (route) =>
    route.fulfill({ status: 502, body: 'broken gateway' }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  await page.getByLabel('IP 地址').fill('192.0.2.99');
  await page.getByRole('button', { name: '保存配置' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByText('配置已保存，但界面未能刷新。', { exact: false })).toBeVisible();
  expect(saves).toBe(1);
});

test('an externally changed config cannot be overwritten from a stale editor', async ({
  page,
  request,
}) => {
  const state = await fixture(page, request);
  let saves = 0;
  await page.route('**/api/rpc', (route) => {
    saves++;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  await page.getByLabel('IP 地址').fill('192.0.2.99');
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'retry: 100\ndata: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  state.config.assets[0].ip = '192.0.2.81';
  await page
    .getByRole('button', { name: '重新连接' })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.locator('.session-heading')).toContainText('192.0.2.81');
  await page.getByRole('button', { name: '保存配置' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('配置在编辑期间发生变化');
  await expect(page.getByLabel('IP 地址')).toHaveValue('192.0.2.99');
  expect(saves).toBe(0);
});
