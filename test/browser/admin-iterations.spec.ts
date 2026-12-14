import { selectedTab } from './selected-tab';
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

async function rejectAssetSaves(page: Page) {
  const attempts: unknown[] = [];
  await page.route('**/api/rpc', (route) => {
    attempts.push(route.request().postDataJSON().args.config.assets);
    return route.fulfill({
      status: 400,
      json: { ok: false, error: { code: 'BUSY', message: '保存被拒绝' } },
    });
  });
  return attempts;
}

test('new asset defaults to disabled but can explicitly opt into connections', async ({
  page,
  request,
}) => {
  const { config } = await fixture(page, request);
  const attempts = await rejectAssetSaves(page);
  await page.goto('/');
  await page.getByRole('button', { name: '添加资产' }).click();
  const enabled = page.getByRole('checkbox', { name: '允许建立新连接' });
  await expect(enabled).not.toBeChecked();
  await enabled.check();
  await expect(enabled).toBeChecked();
  await page.getByLabel('服务器名称').fill('appended');
  await page.getByLabel('IP 地址').fill('192.0.2.11');
  const save = page.getByRole('button', { name: '保存配置' });
  for (const active of [true, false]) {
    await enabled.setChecked(active);
    await save.click();
    await expect(save).toBeEnabled();
    expect(attempts.at(-1)).toEqual([
      ...config.assets,
      { name: 'appended', ip: '192.0.2.11', bastion: config.bastions[0].id, enabled: active },
    ]);
  }
  const dialog = page.getByRole('dialog', { name: '资产配置' });
  await expect(dialog.getByRole('alert')).toHaveText('保存被拒绝');
  await page.keyboard.press('Escape');
  await expect(dialog.getByRole('button', { name: '继续编辑' })).toBeFocused();
  await expect(dialog.getByRole('alert')).toHaveCount(1);
  await expect(dialog.getByLabel('服务器名称')).toHaveValue('appended');
});

test('discarded additions and failed switch saves leave the original configuration intact', async ({
  page,
  request,
}) => {
  const state = await fixture(page, request);
  const attempts = await rejectAssetSaves(page);
  await page.goto('/');
  await page.getByRole('button', { name: '添加资产' }).click();
  await page.getByLabel('服务器名称').fill('discard');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '不保存' }).click();
  await expect(page.locator('.asset-body strong')).toHaveText(['demo', 'staging']);
  const all = page.getByRole('switch', { name: '全部资产连接' });
  const staging = page.getByRole('switch', { name: '连接开关 staging' });
  await expect(all).toHaveText('部分启用');
  await expect(all).toHaveAccessibleDescription(/点击将启用全部资产连接/);
  await expect(staging).toHaveAttribute('title', '启用此资产的连接');
  await all.click();
  await expect(page.getByRole('alert')).toContainText('保存被拒绝');
  await expect(all).not.toBeChecked();
  await expect(staging).not.toBeChecked();
  const demo = page.getByRole('switch', { name: '连接开关 demo' });
  await demo.click();
  await expect(demo).toBeEnabled();
  await expect(demo).toBeChecked();
  const [first, second] = state.config.assets;
  expect(attempts).toEqual([
    [
      { ...first, enabled: true },
      { ...second, enabled: true },
    ],
    [{ ...first, enabled: false }, second],
  ]);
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

test('linked IDs stay read-only without locking a new ID with the same prefix', async ({
  page,
  request,
}) => {
  const state = await fixture(page, request);
  const id = state.config.bastions[0].id;
  await page.goto('/');
  await page.getByRole('button', { name: '系统配置' }).click();
  const linked = page.getByRole('group', { name: '堡垒机 1', exact: true });
  const identifier = linked.getByLabel('标识');
  await expect(identifier).not.toBeEditable();
  await expect(identifier).toHaveAccessibleDescription(/标识只读.*显示名称.*demo、staging/);
  await linked.getByLabel('显示名称').fill('新名称');
  await expect(identifier).toHaveValue(id);
  await expect(linked.getByRole('button', { name: '删除堡垒机 1' })).toBeDisabled();

  await page.getByRole('button', { name: '添加堡垒机' }).click();
  const draft = page.getByRole('group', { name: '堡垒机 2', exact: true });
  const newId = draft.getByLabel('标识');
  await expect(newId).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(draft.getByLabel('显示名称')).toBeFocused();
  const save = page.getByRole('button', { name: '保存配置' });
  for (const value of ['bad.id', 'a'.repeat(65)]) {
    await newId.fill(value);
    await expect(newId).toHaveAttribute('aria-invalid', 'true');
    await expect(newId).toHaveAccessibleDescription(/堡垒机标识限 1 至 64/);
    await expect(save).toBeDisabled();
  }
  await newId.fill(id);
  await expect(newId).toBeEditable();
  await expect(newId).toHaveAttribute('aria-invalid', 'true');
  await expect(newId).toHaveAccessibleDescription(/与堡垒机 1 的标识重复/);
  await expect(identifier).toHaveAccessibleDescription(/标识只读.*显示名称.*demo、staging/);
  await expect(save).toBeDisabled();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('button', { name: '保存并关闭' })).toBeDisabled();
  await page.getByRole('button', { name: '继续编辑' }).click();
  await newId.fill(id + '-backup');
  await expect(newId).not.toHaveAttribute('aria-invalid', 'true');
  await expect(newId).toHaveAccessibleDescription('');
  await expect(save).toBeEnabled();
  await expect(draft.getByRole('button', { name: '删除堡垒机 2' })).toBeEnabled();
});

test('duplicate bastion hints follow the first remaining peer after a deletion', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '系统配置' }).click();
  const id = (index: number) =>
    page.getByRole('group', { name: `堡垒机 ${index}`, exact: true }).getByLabel('标识');
  for (const n of [2, 3, 4]) {
    await page.getByRole('button', { name: '添加堡垒机' }).click();
    await id(n).fill('constructor');
  }
  await expect(id(2)).toHaveAccessibleDescription(/与堡垒机 3 的标识重复/);
  await expect(id(4)).toHaveAccessibleDescription(/与堡垒机 2 的标识重复/);
  await page.getByRole('button', { name: '删除堡垒机 2' }).click();
  await expect(id(3)).toHaveAccessibleDescription(/与堡垒机 2 的标识重复/);
  await id(2).fill('other');
  await expect(id(3)).toHaveAccessibleDescription('');
  await expect(id(1)).toHaveAccessibleDescription(/标识只读.*demo、staging/);
  await page.getByRole('button', { name: '还原表单' }).click();
  await expect(id(2)).toHaveCount(0);
  await expect(id(1)).not.toBeEditable();
});

test('Escape closes a clean editor after the focused control disappears or disables', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  const open = page.getByRole('button', { name: '系统配置' });
  const dialog = page.getByRole('dialog');
  for (const reset of [false, true]) {
    await open.click();
    if (reset) {
      await dialog.getByLabel('占用时长（秒）').fill('550');
      await dialog.getByRole('button', { name: '还原表单' }).click();
    } else {
      await dialog.getByRole('button', { name: '添加堡垒机' }).click();
      await dialog.getByRole('button', { name: '删除堡垒机 2' }).click();
    }
    await expect(dialog.locator(':focus')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
  }
});

test('undo restores the edited asset draft rather than its older values', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  await page.getByLabel('服务器名称').fill('renamed');
  await page.getByLabel('IP 地址').fill('192.0.2.99');
  await page.getByRole('button', { name: '删除服务器 2' }).click();
  await expect(page.getByText('待删除：staging（192.0.2.10）')).toBeVisible();
  await expect(page.getByRole('button', { name: '撤销删除' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('服务器名称')).toBeFocused();
  await expect(page.getByLabel('服务器名称')).toHaveValue('renamed');
  await expect(page.getByLabel('IP 地址')).toHaveValue('192.0.2.99');
  await page.getByRole('button', { name: '还原表单' }).click();
  await expect(page.getByLabel('IP 地址')).toHaveValue('192.0.2.10');
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('a rejected deletion submits only surviving assets and keeps the edited row for undo', async ({
  page,
  request,
}) => {
  const state = await fixture(page, request);
  const saved: unknown[] = [];
  await page.route('**/api/rpc', (route) => {
    saved.push(route.request().postDataJSON().args.config.assets);
    return route.fulfill({
      status: 400,
      json: { ok: false, error: { code: 'BUSY', message: '连接仍在使用' } },
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '配置 demo' }).click();
  await page.getByLabel('服务器名称').fill('edited');
  await page.getByRole('button', { name: '删除服务器 1' }).click();
  await expect(page.getByLabel('服务器名称')).toHaveCount(0);
  expect(saved).toHaveLength(0);
  await page.getByRole('button', { name: '保存配置' }).click();
  await expect(page.getByText('连接仍在使用')).toBeVisible();
  expect(saved).toEqual([[state.config.assets[1]]]);
  await page.getByRole('button', { name: '撤销删除' }).click();
  await expect(page.getByLabel('服务器名称')).toHaveValue('edited');
  await expect(page.getByLabel('服务器名称')).toBeFocused();
});

test('invalid and duplicate server names block both saves until corrected', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  const name = page.getByLabel('服务器名称');
  const save = page.getByRole('button', { name: '保存配置' });
  for (const value of ['web~logs', 'x'.repeat(65)]) {
    await name.fill(value);
    await expect(name).toHaveAccessibleDescription(/1 至 64/);
    await expect(save).toBeDisabled();
  }
  await name.fill('demo');
  await expect(save).toBeDisabled();
  await name.press('Escape');
  await expect(page.getByRole('button', { name: '保存并关闭' })).toBeDisabled();
  await page.getByRole('button', { name: '继续编辑' }).click();
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('已有同名资产，请改用不同的名称。')).toBeVisible();
  await name.fill('stage_2-' + 'x'.repeat(56));
  await expect(save).toBeEnabled();
  await expect(name).toHaveAccessibleDescription('');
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

for (const status of [502, 206, 200]) {
  test(`a failed refresh after a confirmed config save never asks for another save: ${status}`, async ({
    page,
    request,
  }) => {
    const state = structuredClone(await fixture(page, request));
    state.config.assets[1].ip = '192.0.2.77';
    let saves = 0;
    await page.route('**/api/rpc', (route) => {
      saves++;
      return route.fulfill({ json: { ok: true } });
    });
    await page.route('**/api/state', (route) =>
      route.fulfill({
        status,
        headers: status === 200 ? { 'Content-Range': 'bytes 0-20/100' } : {},
        json: state,
      }),
    );
    await page.goto('/');
    await page.getByRole('button', { name: '配置 staging' }).click();
    await page.getByLabel('IP 地址').fill('192.0.2.99');
    await page.getByRole('button', { name: '保存配置' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByText('配置已保存，但界面未能刷新。', { exact: false })).toBeVisible();
    expect(saves).toBe(1);
    await page.getByRole('button', { name: '配置 staging' }).click();
    await expect(page.getByLabel('IP 地址')).toHaveValue('192.0.2.10');
  });
}

for (const scenario of ['changed config', 'restored config', 'no-op save']) {
  test(`an older post-save read cannot replace a newer stream: ${scenario}`, async ({
    page,
    request,
  }) => {
    const state = await fixture(page, request);
    const saved = structuredClone(state);
    if (scenario !== 'no-op save') {
      saved.config.leaseSeconds = 350;
      saved.configRevision = '1'.repeat(64);
    }
    const latest = structuredClone(state);
    if (scenario === 'changed config') {
      latest.config.leaseSeconds = 450;
      latest.configRevision = '2'.repeat(64);
    }
    latest.operations = [
      {
        asset: 'demo',
        id: 'recent',
        createdAt: 1,
        command: 'fixture',
        status: 'completed',
        exitCode: 0,
        outputDropped: false,
      },
    ];
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route('**/api/rpc', (route) => route.fulfill({ json: { ok: true } }));
    await page.route('**/api/state', async (route) => {
      reading.resolve();
      await release.promise;
      await route.fulfill({ json: saved });
    });
    await page.goto('/');
    const open = page.getByRole('button', { name: '系统配置' });
    const seconds = page.getByLabel('占用时长（秒）');
    const history = page.locator('.history summary');
    try {
      await open.click();
      await seconds.fill(String(saved.config.leaseSeconds));
      await page.getByRole('button', { name: '保存配置' }).click();
      await reading.promise;
      await page.route('**/api/events', (route) =>
        route.fulfill({
          contentType: 'text/event-stream',
          body:
            'retry: 60000\n' +
            [saved, latest]
              .map((snapshot) => 'data: ' + JSON.stringify(snapshot) + '\n\n')
              .join(''),
        }),
      );
      await page
        .getByRole('button', { name: '重新连接' })
        .evaluate((b: HTMLButtonElement) => b.click());
      await expect(history).toHaveText('最近操作 (1)');
    } finally {
      release.resolve();
    }
    await expect(page.getByRole('dialog')).toBeHidden();
    await open.click();
    await expect(seconds).toHaveValue(String(latest.config.leaseSeconds));
    await expect(history).toHaveText('最近操作 (1)');
  });
}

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
  state.config.assets[1].ip = '192.0.2.82';
  state.configRevision = 'f'.repeat(64);
  await page
    .getByRole('button', { name: '重新连接' })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.locator('.terminal-title')).toContainText('192.0.2.81');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('配置在编辑期间发生变化');
  await expect(dialog.getByRole('button', { name: '保存配置' })).toBeDisabled();
  await page.getByLabel('IP 地址').press('Enter');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog.getByRole('button', { name: '保存并关闭' })).toBeDisabled();
  await dialog.getByRole('button', { name: '继续编辑' }).click();
  await expect(page.getByLabel('IP 地址')).toHaveValue('192.0.2.99');
  await dialog.getByRole('button', { name: '取消' }).click();
  await dialog.getByRole('button', { name: '不保存' }).click();
  await page.getByRole('button', { name: '配置 staging' }).click();
  await expect(page.getByLabel('IP 地址')).toHaveValue('192.0.2.82');
  await expect(dialog.getByRole('button', { name: '保存配置' })).toBeEnabled();
  expect(saves).toBe(0);
});

test('unchanged asset cards edit and toggle against the latest displayed settings', async ({
  page,
  request,
}) => {
  const state = await fixture(page, request);
  const saves: unknown[] = [];
  await page.route('**/api/rpc', (route) => {
    saves.push(route.request().postDataJSON().args);
    return route.fulfill({
      status: 409,
      json: { ok: false, error: { code: 'CONFIG_CONFLICT', message: '未保存' } },
    });
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: '配置 staging' })).toBeVisible();
  state.config.leaseSeconds = 412;
  state.configRevision = 'c'.repeat(64);
  state.portal[state.config.bastions[0].id].status = 'awaiting_code';
  await page.getByRole('button', { name: '重新连接' }).click();
  await expect(page.getByRole('button', { name: '门户待验证码' })).toBeVisible();
  await page.getByRole('button', { name: '配置 staging' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '保存配置' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('未保存');
  await dialog.getByRole('button', { name: '取消' }).click();
  await page.getByRole('switch', { name: '连接开关 staging' }).click();
  await expect(page.getByRole('alert')).toContainText('未保存');
  const latest = { config: state.config, expectedRevision: state.configRevision };
  const enabled = structuredClone(latest);
  enabled.config.assets[1].enabled = true;
  expect(saves).toEqual([latest, enabled]);
});

test('the daemon rejects the second window even when its state stream is stale', async ({
  page,
  request,
  context,
}) => {
  const before = await (await request.get('/api/state')).json();
  const second = await context.newPage();
  // The second tab never receives the first tab's update.
  await second.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(before) + '\n\n',
    }),
  );
  const save = (window: Page) => window.getByRole('button', { name: '保存配置' });
  try {
    await page.goto('/');
    await second.goto('/');
    for (const window of [page, second])
      await window.getByRole('button', { name: '系统配置' }).click();
    const seconds = before.config.leaseSeconds + 50;
    const count = before.config.maxSshConnections + 1;
    await page.getByLabel('占用时长（秒）').fill(String(seconds));
    await second.getByLabel('每个资产的 SSH 并行上限').fill(String(count));
    await save(page).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    const rejection = second.waitForResponse(
      (r) => r.url().endsWith('/api/rpc') && r.request().postDataJSON().action === 'config_save',
    );
    await save(second).click();
    expect((await rejection).status()).toBe(409);
    await expect(second.getByRole('dialog').getByRole('alert')).toContainText('未保存');
    await expect(second.getByLabel('每个资产的 SSH 并行上限')).toHaveValue(String(count));
    const after = await (await request.get('/api/state')).json();
    expect(after.config.leaseSeconds).toBe(seconds);
    expect(after.config.maxSshConnections).toBe(before.config.maxSshConnections);
    expect(after.configRevision).not.toBe(before.configRevision);
    const unconditional = await request.post('/api/rpc', {
      data: { action: 'config_save', args: { config: before.config } },
    });
    expect(unconditional.status()).toBe(400);
    expect((await (await request.get('/api/state')).json()).config.leaseSeconds).toBe(seconds);
  } finally {
    await second.close();
    const current = await (await request.get('/api/state')).json();
    expect(
      (
        await request.post('/api/rpc', {
          data: {
            action: 'config_save',
            args: { config: before.config, expectedRevision: current.configRevision },
          },
        })
      ).ok(),
    ).toBe(true);
  }
});

for (const field of ['sessions', 'operations', 'batches', 'assets', 'portal'] as const) {
  test(
    'valid JSON with a malformed ' + field + ' entry preserves the current workspace',
    async ({ page, request }) => {
      const state = await (await request.get('/api/state')).json();
      const bad = structuredClone(state);
      if (field === 'assets') bad.config.assets = [null];
      else if (field === 'portal') bad.portal[state.config.assets[0].bastion] = null;
      else bad[field] = [null];
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.route('**/api/events', (route) =>
        route.fulfill({
          contentType: 'text/event-stream',
          body: 'data: ' + JSON.stringify(state) + '\n\ndata: ' + JSON.stringify(bad) + '\n\n',
        }),
      );
      await page.goto('/');
      await expect(selectedTab(page).filter({ hasText: /^demo$/ })).toBeVisible();
      await expect(page.getByRole('button', { name: '重新连接' })).toBeVisible();
      await page.getByLabel('搜索资产').fill('demo');
      await expect(page.locator('.asset-body')).toContainText('demo');
      await page.unroute('**/api/events');
      await page.getByRole('button', { name: '重新连接' }).click();
      await expect(page.locator('.connection-status')).toHaveText('在线');
      expect(errors).toEqual([]);
    },
  );
}

test('saving before close runs native validation and keeps an invalid draft editable', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  const attempts = await rejectAssetSaves(page);
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  const ip = page.getByLabel('IP 地址');
  await ip.fill('');
  await ip.press('Escape');
  await page.getByRole('button', { name: '保存并关闭' }).click();
  await expect(ip).toBeFocused();
  await expect(ip).toHaveValue('');
  await expect(page.getByRole('button', { name: '继续编辑' })).toHaveCount(0);
  expect(attempts).toHaveLength(0);
  await ip.fill('192.0.2.7');
  await ip.press('Escape');
  await page.getByRole('button', { name: '保存并关闭' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('保存被拒绝');
  expect(attempts).toHaveLength(1);
  await expect(ip).toHaveValue('192.0.2.7');
});

test('continuing after Escape returns keyboard input to the edited field', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  const ip = page.getByLabel('IP 地址');
  await ip.fill('192.0.2.9');
  await ip.press('Escape');
  await expect(page.getByRole('button', { name: '继续编辑' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(ip).toBeFocused();
  await page.keyboard.type('8');
  await expect(ip).toHaveValue('192.0.2.98');
});

test('restoring the implicit enabled default does not leave a dirty asset draft', async ({
  page,
  request,
}) => {
  const state = await fixture(page, request);
  delete state.config.assets[0].enabled;
  await page.route('**/api/state', (route) => route.fulfill({ json: state }));
  await page.routeWebSocket(/.*/, () => {});
  await page.goto('/');
  await page.getByRole('button', { name: '配置 demo', exact: true }).click();
  const enabled = page.getByRole('checkbox', { name: '允许建立新连接' });
  const reset = page.getByRole('button', { name: '还原表单' });
  await expect(enabled).toBeChecked();
  await enabled.uncheck();
  await expect(reset).toBeEnabled();
  await enabled.check();
  await expect(reset).toBeDisabled();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
});

test('invalid IPv4 drafts block both saves until corrected, without blocking removal', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  const ip = page.getByLabel('IP 地址');
  const save = page.getByRole('button', { name: '保存配置' });
  for (const address of ['192.0.2', '192.0.2.256', '192.0.2.01']) {
    await ip.fill(address);
    await expect(ip).toHaveAttribute('aria-invalid', 'true');
    await expect(ip).toHaveAccessibleDescription(/IPv4.*255/);
    await expect(save).toBeDisabled();
  }
  await ip.press('Escape');
  await expect(page.getByRole('button', { name: '保存并关闭' })).toBeDisabled();
  await page.getByRole('button', { name: '继续编辑' }).click();
  await page.getByRole('button', { name: '删除服务器 2' }).click();
  await expect(save).toBeEnabled();
  await page.getByRole('button', { name: '撤销删除' }).click();
  await expect(save).toBeDisabled();
  await ip.fill('192.0.2.255');
  await expect(ip).not.toHaveAttribute('aria-invalid', 'true');
  await expect(ip).toHaveAccessibleDescription('');
  await expect(save).toBeEnabled();
});

test('duplicate connections identify the conflicting asset but allow a shared IP for different users', async ({
  page,
  request,
}) => {
  const state = await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  const ip = page.getByLabel('IP 地址');
  const username = page.getByLabel('服务器用户名');
  const save = page.getByRole('button', { name: '保存配置' });
  await ip.fill(state.config.assets[0].ip);
  for (const field of [ip, username, page.getByLabel('所属堡垒机')]) {
    await expect(field).toHaveAccessibleDescription(/「demo」的连接重复/);
  }
  await expect(save).toBeDisabled();
  await ip.press('Escape');
  await expect(page.getByRole('button', { name: '保存并关闭' })).toBeDisabled();
  await page.getByRole('button', { name: '继续编辑' }).click();
  await username.fill('other-user');
  await expect(ip).toHaveAccessibleDescription('');
  await expect(save).toBeEnabled();
});

test('same-name bastions can be distinguished before changing an asset connection', async ({
  page,
  request,
}) => {
  const { config } = await fixture(page, request);
  const first = config.bastions[0];
  first.name = '机房';
  config.bastions.push({ name: first.name, id: 'backup', host: '192.0.2.88' });
  await page.goto('/');
  await page.getByRole('button', { name: '配置 staging' }).click();
  const select = page.getByLabel('所属堡垒机');
  const save = page.getByRole('button', { name: '保存配置' });
  await expect(select).toHaveAccessibleDescription('主机地址：' + first.host);
  await page.getByLabel('IP 地址').fill(config.assets[0].ip);
  await expect(select).toHaveAccessibleDescription(/连接重复/);
  await expect(save).toBeDisabled();
  await select.selectOption({ label: '机房（backup）' });
  await expect(select).toHaveValue('backup');
  await expect(select).toHaveAccessibleDescription('主机地址：192.0.2.88');
  await expect(save).toBeEnabled();
  await page.getByRole('button', { name: '还原表单' }).click();
  await expect(select).toHaveValue(first.id);
  await expect(select).toHaveAccessibleDescription('主机地址：' + first.host);
});

test('removing a new asset leaves nothing to save but still allows undo', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '添加资产' }).click();
  await page.getByLabel('服务器名称').fill('draft');
  const remove = page.getByRole('button', { name: '删除服务器 3' });
  await remove.click();
  await expect(page.getByText('已移除未保存的新资产', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存配置' })).toBeDisabled();
  await page.getByRole('button', { name: '撤销删除' }).click();
  await expect(page.getByLabel('服务器名称')).toHaveValue('draft');
  await remove.click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
});

test('malformed discovery keeps the workspace usable for a second read', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  const actions: string[] = [];
  await page.route('**/api/rpc', (route) => {
    actions.push(route.request().postDataJSON().action);
    const result = actions.length === 1 ? [null] : [];
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  const open = page.getByRole('button', { name: '导入已有连接' });
  await open.click();
  await expect(page.getByRole('alert')).toContainText('无法读取已有连接列表');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(selectedTab(page)).toHaveText('demo');
  await open.click();
  await expect(page.getByText('没有发现可导入的连接。')).toBeVisible();
  await expect(page.getByRole('button', { name: '导入连接', exact: true })).toBeDisabled();
  expect(actions).toEqual(['discover', 'discover']);
});

test('import choices and focus belong only to the open dialog', async ({ page, request }) => {
  await fixture(page, request);
  const actions: string[] = [];
  await page.route('**/api/rpc', (route) => {
    actions.push(route.request().postDataJSON().action);
    const result = ['first', 'first', 'second'].map((name, i) => ({
      name,
      socket: 'fixture',
      pane: '%' + i,
    }));
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  const open = page.getByRole('button', { name: '导入已有连接' });
  const choices = page.getByRole('combobox', { name: '已有连接' });
  await open.click();
  await expect(choices.locator('option')).toHaveText(['first · fixture', 'second · fixture']);
  await choices.focus();
  await choices.selectOption('1');
  await expect(choices).toBeFocused();
  await choices.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(open).toBeFocused();
  await page.getByRole('button', { name: '系统配置' }).click();
  await expect(page.getByRole('heading', { name: '系统配置' })).toBeVisible();
  await page.keyboard.press('Escape');
  await open.click();
  await expect(choices).toHaveValue('0');
  await page.getByRole('button', { name: '导入连接', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  expect(actions).toEqual(['discover', 'discover', 'import']);
});

test('a rejected import keeps its choice, reports in the dialog and restores keyboard focus', async ({
  page,
  request,
}) => {
  await fixture(page, request);
  const pending = Promise.withResolvers<void>();
  await page.route('**/api/rpc', async (route) => {
    if (route.request().postDataJSON().action === 'discover') {
      const result = ['first', 'second'].map((name) => ({ name, socket: 'fixture', pane: 'abc' }));
      return route.fulfill({ json: { ok: true, result } });
    }
    await pending.promise;
    return route.fulfill({
      status: 400,
      json: { ok: false, error: { code: 'BUSY', message: '导入被拒绝' } },
    });
  });
  await page.goto('/');
  const open = page.getByRole('button', { name: '导入已有连接' });
  const dialog = page.getByRole('dialog', { name: '导入已有 tmux 连接' });
  const choice = dialog.getByLabel('已有连接');
  await open.click();
  await choice.selectOption('1');
  try {
    await dialog.getByRole('button', { name: '导入连接', exact: true }).click();
    await expect(choice).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
  } finally {
    pending.resolve();
  }
  await expect(dialog.getByRole('alert')).toHaveText('导入被拒绝');
  await expect(choice).toHaveValue('1');
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();
  await open.click();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

for (const pending of ['discover', 'import', 'import failure']) {
  test(`late ${pending} cannot replace or close a newer configuration dialog`, async ({
    page,
    request,
  }) => {
    await fixture(page, request);
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    await page.route('**/api/rpc', async (route) => {
      const { action } = route.request().postDataJSON();
      if (action === 'import' && pending === 'import failure') {
        await held;
        return route.fulfill({
          status: 400,
          json: { ok: false, error: { code: 'BUSY', message: '导入被拒绝' } },
        });
      }
      if (action === pending) await held;
      const result =
        action === 'discover' ? [{ name: 'first', socket: 'fixture', pane: 'abc' }] : {};
      await route.fulfill({ json: { ok: true, result } });
    });
    await page.goto('/');
    const seconds = page.getByLabel('占用时长（秒）');
    try {
      await page.getByRole('button', { name: '导入已有连接' }).click();
      if (pending !== 'discover') {
        await page.getByRole('button', { name: '导入连接', exact: true }).click();
        await expect(page.getByRole('combobox', { name: '已有连接' })).toBeDisabled();
        await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
      }
      await page.getByRole('button', { name: '系统配置' }).click();
      await expect(seconds).toBeDisabled();
    } finally {
      finish();
    }
    await expect(seconds).toBeEnabled();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: '已有连接' })).toHaveCount(0);
  });
}
