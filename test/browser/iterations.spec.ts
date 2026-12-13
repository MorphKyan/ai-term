import { test, expect, type Page, type APIRequestContext } from '@playwright/test';

async function workspace(page: Page, request: APIRequestContext) {
  const state = await (await request.get('/api/state')).json();
  const base = state.config.assets[0];
  state.config.assets = [
    base,
    { ...base, name: 'fixture-10', enabled: false },
    { ...base, name: 'fixture-2' },
  ];
  state.sessions = [
    { asset: base.name, ip: base.ip, status: 'ready', connected: true },
    { asset: base.name + '~scratch', ip: base.ip, status: 'ready', connected: true },
    { asset: 'fixture-10', ip: base.ip, status: 'disconnected' },
    { asset: 'fixture-2', ip: base.ip, status: 'disconnected' },
  ];
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  return state;
}

test('batch history renders on demand and remembers its outcome filter', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.batches = [
    {
      id: 'finished',
      status: 'cancelled',
      index: 2,
      assets: ['demo', 'fixture-2', 'fixture-10'],
      results: [
        { asset: 'demo', outcome: '已连接' },
        { asset: 'fixture-2', outcome: '资产已移除或停用，已跳过' },
      ],
    },
  ];
  await page.goto('/');
  const history = page.locator('details.history').filter({ hasText: '上次批量登录' });
  const summary = history.locator('summary');
  const rows = history.locator('p');
  await expect(summary).toContainText('已连接 1 · 已跳过 1 · 无结果记录 1');
  await expect(rows).toHaveCount(0);
  await summary.click();
  await expect(rows).toHaveCount(3);
  const filter = page.getByLabel('筛选批量登录结果');
  await filter.selectOption('已跳过');
  await expect(rows).toHaveText(['fixture-2 · 资产已移除或停用，已跳过']);
  await summary.click();
  await expect(rows).toHaveCount(0);
  await summary.press('Enter');
  await expect(filter).toHaveValue('已跳过');
  await expect(rows).toHaveText(['fixture-2 · 资产已移除或停用，已跳过']);
  await filter.selectOption('无结果记录');
  await expect(rows).toHaveText(['fixture-10 · 无结果记录']);
});

test('a viewed sibling survives reload without taking over', async ({ page, request }) => {
  await workspace(page, request);
  await page.goto('/');
  await page.locator('.connections button[title="demo~scratch"]').click();
  await expect(page).toHaveURL(/asset=demo%7Escratch/);
  await page.reload();
  await expect(page.locator('h1')).toHaveText('demo~scratch');
  await expect(page.getByRole('button', { name: '释放', exact: true })).toBeDisabled();
});

test('restoring and returning to SSH sessions reveals their cards inside a long grid', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.config.maxSshConnections = 40;
  for (let i = 1; i <= 30; i++)
    state.sessions.push({ ...state.sessions[0], asset: 'demo~slot' + i });
  await page.routeWebSocket(/.*/, () => {});
  await page.goto('/?asset=demo~slot30');
  const selected = page.locator('.connection-list button[aria-pressed="true"]');
  const visibleInsideGrid = () =>
    selected.evaluate((card) => {
      const grid = card.parentElement!;
      const top = grid.getBoundingClientRect().top + grid.clientTop;
      const bounds = card.getBoundingClientRect();
      return bounds.top >= top - 1 && bounds.bottom <= top + grid.clientHeight + 1;
    });
  await expect(selected).toHaveAttribute('title', 'demo~slot30');
  await expect.poll(visibleInsideGrid).toBe(true);
  await page.getByRole('button', { name: '返回默认连接' }).click();
  await expect(selected).toHaveAttribute('title', 'demo');
  await expect.poll(visibleInsideGrid).toBe(true);
});

test('disabled assets can be isolated and are never batch-selectable', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.goto('/');
  await page.getByLabel('资产启用状态').selectOption('disabled');
  await expect(page.locator('.asset-body strong')).toHaveText(['fixture-10']);
  await expect(page.getByRole('checkbox', { name: '选择 fixture-10' })).toBeDisabled();
  await page.locator('.asset-body').click();
  await expect(page.getByText('此资产已停用。', { exact: false })).toBeVisible();
});

test('disabling one checked asset drops only that selection, including after re-enabling', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  await page.route('**/api/rpc', (route) => {
    state.config = route.request().postDataJSON().args.config;
    return route.fulfill({ json: { ok: true, result: {} } });
  });
  await page.route('**/api/state', (route) => route.fulfill({ json: state }));
  await page.goto('/');
  await page.getByRole('button', { name: '全选', exact: true }).click();
  const toggle = page.getByRole('switch', { name: '连接开关 demo' });
  await toggle.click();
  await expect(page.getByRole('button', { name: '取消全部勾选 (1)' })).toBeVisible();
  await expect(page.getByLabel('选择 demo')).toBeDisabled();
  await toggle.click();
  await expect(page.getByLabel('选择 demo')).toBeEnabled();
  await expect(page.getByLabel('选择 demo')).not.toBeChecked();
  await expect(page.getByLabel('选择 fixture-2')).toBeChecked();
  await expect(page.getByRole('button', { name: '串行登录 (1)' })).toBeEnabled();
});

test('an open terminal stream only suggests takeover on eligible SSH sessions', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.routeWebSocket(/.*/, () => {});
  await page.goto('/?asset=fixture-2');
  const status = page.getByRole('status', { name: '终端状态' });
  const takeover = page.getByRole('button', { name: '接管终端' });
  await expect(status).toHaveText('只读监控 · 未连接');
  await expect(takeover).toBeDisabled();
  await page.locator('.asset-body').filter({ hasText: 'fixture-10' }).click();
  await expect(status).toHaveText('只读监控 · 资产已停用');
  await expect(takeover).toBeDisabled();
  await page.locator('.asset-body').filter({ hasText: 'demo' }).click();
  await expect(status).toHaveText('只读监控 · 接管后可输入');
  await expect(takeover).toBeEnabled();
});

test('recovering terminal can be taken over but never promises immediate text input', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.sessions[0].status = 'recovering';
  await page.routeWebSocket(/.*/, () => {});
  await page.route('**/api/rpc', (route) =>
    route.fulfill({ json: { ok: true, result: { lease: { token: 'test' } } } }),
  );
  await page.route('**/api/files', (route) => route.fulfill({ json: [] }));
  await page.goto('/');
  const status = page.getByRole('status', { name: '终端状态' });
  await expect(status).toHaveText('只读监控 · 中断确认中');
  await page.getByRole('button', { name: '接管终端' }).click();
  await expect(status).toHaveText('中断确认中，暂不可输入');
  await expect(page.getByRole('button', { name: '确认终端可复用' })).toBeDisabled();
});

test('natural asset sorting handles numeric suffixes', async ({ page, request }) => {
  await workspace(page, request);
  await page.goto('/');
  await expect(page.locator('.asset-body strong')).toHaveText(['demo', 'fixture-10', 'fixture-2']);
  await page.getByRole('button', { name: '按名称排序' }).click();
  await expect(page.locator('.asset-body strong')).toHaveText(['demo', 'fixture-2', 'fixture-10']);
});

test('batch selection can be cleared even when the selected asset is hidden', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.goto('/');
  await page.getByRole('checkbox', { name: '选择 demo', exact: true }).check();
  await page.getByLabel('搜索资产').fill('fixture');
  await page.getByRole('button', { name: '取消全部勾选 (1)' }).click();
  await page.getByLabel('搜索资产').clear();
  await expect(page.getByRole('checkbox', { name: '选择 demo', exact: true })).not.toBeChecked();
});

test('reveal current clears filters without changing the selected connection', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  const demo = state.config.assets[0];
  state.config.assets.unshift(
    ...Array.from({ length: 40 }, (_, index) => ({ ...demo, name: 'server-' + index })),
  );
  await page.routeWebSocket(/.*/, () => {});
  await page.goto('/?asset=demo~scratch');
  await page.getByLabel('搜索资产').fill('fixture');
  await page.getByRole('button', { name: '显示当前资产' }).click();
  await expect(page.getByLabel('搜索资产')).toHaveValue('');
  const current = page.locator('.asset-body[aria-current="true"]');
  await expect(current).toBeFocused();
  await expect(current).toBeInViewport();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.asset-body').filter({ hasText: 'fixture-10' })).toBeFocused();
  await page.getByLabel('搜索资产').fill('no-match');
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(page.getByLabel('搜索资产')).toBeFocused();
  await expect(page.locator('h1')).toHaveText('demo~scratch');
});

test('favorites persist locally and filter to the saved assets', async ({ page, request }) => {
  await workspace(page, request);
  await page.goto('/');
  await page.getByRole('button', { name: '收藏 fixture-2' }).click();
  await page.reload();
  await page.getByRole('button', { name: '只看收藏' }).click();
  await expect(page.locator('.asset-body strong')).toHaveText(['fixture-2']);
});

test('a blocked preference write preserves tab-local favorites through later edits', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.addInitScript(() => {
    localStorage.setItem('aiterm:favorites', JSON.stringify(['fixture-2', 42]));
    Storage.prototype.setItem = () => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: '收藏 demo' }).click();
  await page.getByRole('button', { name: '收藏 fixture-10' }).click();
  await page.getByRole('button', { name: '只看收藏' }).click();
  await expect(page.locator('.asset-body strong')).toHaveText(['demo', 'fixture-10', 'fixture-2']);
  await page.getByRole('button', { name: '按名称排序' }).click();
  await expect(page.locator('.asset-body strong')).toHaveText(['demo', 'fixture-2', 'fixture-10']);
  await page.getByRole('button', { name: '收藏 fixture-2' }).click();
  await expect(page.locator('.asset-body strong')).toHaveText(['demo', 'fixture-10']);
});

test('the running filter selects the precise busy sibling', async ({ page, request }) => {
  const state = await workspace(page, request);
  state.sessions[1].activeOperation = 'synthetic-job';
  await page.goto('/');
  await page.locator('.asset-search').getByRole('button', { name: '执行中', exact: true }).click();
  await expect(page.locator('.asset-body strong')).toHaveText(['demo']);
  await page.locator('.asset-body').click();
  await expect(page.locator('h1')).toHaveText('demo~scratch');
});

test('canceling close keeps the current SSH session', async ({ page, request }) => {
  await workspace(page, request);
  let closes = 0;
  await page.route('**/api/rpc', (route) => {
    if (route.request().postDataJSON().action === 'close') closes++;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/?asset=demo~scratch');
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByRole('button', { name: '关闭连接' }).click();
  await expect(page.locator('h1')).toHaveText('demo~scratch');
  expect(closes).toBe(0);
});

test('a late close response never changes the asset the user switched to', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/rpc', async (route) => {
    if (route.request().postDataJSON().action === 'close') await wait;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/?asset=demo~scratch');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '关闭连接' }).click();
  await page.locator('.asset-body').filter({ hasText: 'fixture-2' }).click();
  release();
  await expect(page.getByRole('button', { name: '连接 / 复用' })).toBeEnabled();
  await expect(page.locator('h1')).toHaveText('fixture-2');
});

function operations(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: 'fixture-op-' + i,
    asset: 'demo',
    command: 'fixture command ' + i,
    status: i === 0 ? 'unknown' : 'completed',
    exitCode: i === 0 ? null : 0,
    createdAt: 1700000000000,
    finishedAt: 1700000001250,
    outputDropped: false,
  }));
}

test('scope history search without confusing paths in commands with working directories', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  const [a, b] = operations(2);
  state.operations = [
    { ...a, command: 'ls /srv/web' },
    { ...b, cwd: '/srv/web', requestId: 'retry-ABC' },
  ];
  await page.goto('/');
  await page.getByText('最近操作 (2)', { exact: true }).click();
  const scope = page.getByLabel('最近操作搜索范围');
  const search = page.getByLabel('筛选最近操作');
  const rows = page.locator('.history > button');
  await search.fill('/srv/web');
  await expect(rows).toHaveCount(2);
  await scope.selectOption('cwd');
  await expect(rows).toContainText(b.id);
  await scope.selectOption('command');
  await expect(rows).toContainText(a.id);
  await scope.selectOption('id');
  await expect(rows).toHaveCount(0);
  await scope.selectOption('requestId');
  await search.fill('retry-abc');
  await expect(rows).toHaveCount(0);
  await search.fill('retry-ABC');
  await expect(rows).toContainText('请求编号：retry-ABC');
  await expect(rows).toContainText(b.id);
  await page.getByRole('button', { name: '清除操作筛选' }).click();
  await expect(scope).toHaveValue('all');
  await expect(search).toBeFocused();
  await expect(rows).toHaveCount(2);
});

test('narrow history rows wrap command previews and working directories without clipping', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const state = await workspace(page, request);
  state.operations = [
    {
      ...operations(2)[1],
      command: 'inspect ' + 'x'.repeat(88),
      cwd: '/fixture/' + 'y'.repeat(90),
      outputDropped: true,
    },
  ];
  await page.goto('/');
  await page.getByText('最近操作 (1)', { exact: true }).click();
  const preview = page.locator('.history > button code');
  await expect(preview).toContainText(state.operations[0].cwd);
  expect(
    await preview.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth),
  ).toBe(true);
});

test('identical history entries expose their operation IDs before opening a result', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  const [, first, second] = operations(3);
  state.operations = [first, { ...first, id: second.id }];
  await page.goto('/');
  await page.getByText('最近操作 (2)', { exact: true }).click();
  const rows = page.locator('.history > button');
  await expect(rows.getByText(first.id, { exact: true })).toBeVisible();
  await expect(rows.getByText(second.id, { exact: true })).toBeVisible();
  await page.getByLabel('筛选最近操作').fill(second.id);
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(second.id);
  await expect(page.locator('.result')).toHaveCount(0);
});

test('slowest first ranks all matching pages without opening a command', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(25);
  state.operations[24].finishedAt += 5000;
  await page.goto('/');
  await page.getByText('最近操作 (25)', { exact: true }).click();
  const rows = page.locator('.history > button');
  const sort = page.getByLabel('操作排序');
  await page.getByRole('button', { name: '显示更多操作' }).click();
  await expect(rows).toHaveCount(25);
  await sort.selectOption('duration');
  await expect(rows).toHaveCount(20);
  await expect(rows.first()).toContainText('fixture-op-24');
  await page.getByLabel('操作状态').selectOption('completed');
  await expect(rows.first()).toContainText('fixture-op-24');
  await page.getByRole('button', { name: '显示更多操作' }).click();
  await expect(rows).toHaveCount(24);
  await page.getByRole('button', { name: '清除操作筛选' }).click();
  await expect(rows).toHaveCount(20);
  await expect(sort).toHaveValue('duration');
  await expect(page.getByLabel('操作状态')).toHaveValue('all');
  await expect(rows.first()).toContainText('fixture-op-24');
  await page.getByLabel('操作状态').selectOption('completed');
  await sort.selectOption('recent');
  await expect(rows.first()).toContainText('fixture-op-1');
  await expect(page.locator('.result')).toHaveCount(0);
});

test('oldest first orders the entire filtered history and preserves equal start times', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(25);
  state.operations[0].createdAt -= 2000;
  state.operations[24].createdAt -= 1000;
  await page.goto('/');
  await page.getByText('最近操作 (25)', { exact: true }).click();
  const rows = page.locator('.history > button');
  await page.getByLabel('操作状态').selectOption('completed');
  await page.getByRole('button', { name: '显示更多操作' }).click();
  await expect(rows).toHaveCount(24);
  const sort = page.getByLabel('操作排序');
  await sort.selectOption('oldest');
  await expect(rows).toHaveCount(20);
  await expect(rows.first()).toContainText('fixture-op-24');
  await expect(rows.nth(1).locator('.history-id span')).toHaveText('fixture-op-1');
  await sort.selectOption('recent');
  await expect(rows.first().locator('.history-id span')).toHaveText('fixture-op-1');
  await expect(page.locator('.result')).toHaveCount(0);
});

test('history day filter follows browser time and clears without opening a result', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  const midnight = await page.evaluate(() => new Date(2026, 0, 1).getTime());
  const [, first, second] = operations(3);
  state.operations = [
    { ...first, createdAt: midnight, finishedAt: midnight + 5 },
    { ...second, createdAt: midnight - 1000, finishedAt: midnight - 995 },
  ];
  await page.goto('/');
  await page.getByText('最近操作 (2)', { exact: true }).click();
  const rows = page.locator('.history > button');
  const day = page.getByLabel('开始日期（本地时间）');
  await day.fill('2025-12-31');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('2025-12-31 23:59:59');
  await expect(rows).toContainText(second.id);
  await page.getByRole('button', { name: '清除操作筛选' }).click();
  await expect(day).toHaveValue('');
  await expect(rows).toHaveCount(2);
  await expect(page.locator('.result')).toHaveCount(0);
});

test('history execution environment, status and text filters work together', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(3);
  state.operations[1].executionMode = 'session';
  state.operations[2].executionMode = 'subshell';
  state.operations[1].command = state.operations[2].command;
  state.operations[2].exitCode = 2;
  await page.goto('/');
  await page.getByText('最近操作 (3)', { exact: true }).click();
  const rows = page.locator('.history > button');
  await expect(rows.nth(0)).not.toContainText('Shell');
  await expect(rows.nth(1)).toContainText('当前 Shell');
  await expect(rows.nth(2)).toContainText('独立子 Shell');
  const mode = page.getByLabel('执行环境');
  await mode.selectOption('unspecified');
  await expect(rows).toHaveCount(1);
  await expect(rows).not.toContainText('Shell');
  await page.getByRole('button', { name: '清除操作筛选' }).click();
  await expect(mode).toHaveValue('all');
  await expect(rows).toHaveCount(3);
  await page.getByLabel('操作状态').selectOption('unknown');
  await expect(page.locator('.history > button')).toHaveCount(1);
  await page.getByLabel('筛选最近操作').fill('command 2');
  await expect(page.getByText('没有匹配的操作。')).toBeVisible();
  await mode.selectOption('session');
  await page.getByLabel('操作状态').selectOption('nonzero');
  await expect(rows).toHaveCount(0);
  await page.getByLabel('操作状态').selectOption({ label: '退出码 0' });
  await expect(rows).toContainText('fixture-op-1');
  await page.getByLabel('操作状态').selectOption({ label: '退出码 2' });
  await expect(rows).toHaveCount(0);
  await mode.selectOption('subshell');
  await expect(rows).toContainText('fixture-op-2');
  await page.getByLabel('操作状态').selectOption('nonzero');
  await expect(rows).toContainText('fixture command 2');
  await expect(page.locator('.result')).toHaveCount(0);
});

test('clearing an empty history filter restores the first page and search focus', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(25);
  await page.goto('/');
  await page.getByText('最近操作 (25)', { exact: true }).click();
  const search = page.getByLabel('筛选最近操作');
  await page.getByLabel('操作状态').selectOption('unknown');
  await search.fill('command 2');
  await expect(page.getByText('没有匹配的操作。')).toBeVisible();
  await page.getByRole('button', { name: '清除操作筛选' }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(page.getByLabel('操作状态')).toHaveValue('all');
  await expect(page.locator('.history > button')).toHaveCount(20);
  await expect(page.getByRole('button', { name: '显示更多操作' })).toBeVisible();
});

test('history searches all rows while initially rendering only twenty', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(25);
  await page.goto('/');
  await page.getByText('最近操作 (25)', { exact: true }).click();
  await expect(page.locator('.history > button')).toHaveCount(20);
  await page.getByRole('button', { name: '显示更多操作' }).click();
  await expect(page.locator('.history > button')).toHaveCount(25);
  await page.getByLabel('筛选最近操作').fill('fixture-op-24');
  await expect(page.locator('.history > button')).toContainText('fixture command 24');
  await expect(page.locator('.history > button')).toContainText('1.25 秒');
});

test('copying a full history command never replaces the draft or repeats the operation', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  const command = '  ' + '示例'.repeat(60) + '\nsecond line  ';
  const cwd = '/srv/多  空格  ';
  state.operations = [{ ...operations(1)[0], command, cwd }];
  const result = { ...state.operations[0], output: '', truncated: false, cursor: 0 };
  const calls: string[] = [];
  await page.route('**/api/rpc', (route) => {
    calls.push(route.request().postDataJSON().action);
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  const draft = page.getByLabel('命令', { exact: true });
  await draft.fill('keep this');
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  await page.getByText('查看本次操作的完整命令').click();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: '复制完整命令' }).click();
  await expect(page.getByText('已复制完整命令。')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
  await page.getByRole('button', { name: '复制工作目录' }).click();
  await expect(page.getByText('已复制工作目录。')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(cwd);
  await expect(draft).toHaveValue('keep this');
  expect(calls).toEqual(['operation_read']);
});

test('output wrap keeps the original text intact', async ({ page, request }) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const result = {
    ...state.operations[0],
    output: 'unbroken'.repeat(30),
    truncated: false,
    cursor: 240,
  };
  await page.route('**/api/rpc', (route) => route.fulfill({ json: { ok: true, result } }));
  await page.goto('/');
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  const output = page.getByRole('region', { name: '操作输出' });
  const wrap = page.getByRole('button', { name: '输出自动换行' });
  const overflows = () => output.evaluate((el) => el.scrollWidth > el.clientWidth);
  await expect(wrap).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('button', { name: '已加载输出末尾' })).toHaveCount(0);
  await expect(output).toHaveCSS('white-space', 'pre');
  expect(await overflows()).toBe(true);
  await wrap.click();
  await expect(wrap).toHaveAttribute('aria-pressed', 'true');
  await expect(output).toHaveCSS('white-space', 'pre-wrap');
  expect(await overflows()).toBe(false);
  await expect(output).toHaveText(result.output);
  await wrap.click();
  await expect(output).toHaveCSS('white-space', 'pre');
  expect(await overflows()).toBe(true);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: '复制已加载输出' }).click();
  await expect(page.getByText('已复制当前已加载的输出。')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(result.output);
});

test('drafts follow their connection and disappear on reload', async ({ page, request }) => {
  await workspace(page, request);
  await page.goto('/');
  const command = page.getByLabel('命令', { exact: true });
  await command.fill('first draft');
  await page.locator('.connections button[title="demo~scratch"]').click();
  await expect(command).toHaveValue('');
  await command.fill('second draft');
  await page.getByRole('button', { name: '返回默认连接' }).click();
  await expect(command).toHaveValue('first draft');
  const clear = page.getByRole('button', { name: '清空当前草稿' });
  await clear.press('Enter');
  await expect(command).toBeFocused();
  await expect(command).toHaveValue('');
  await page.keyboard.type('replacement');
  await expect(command).toHaveValue('replacement');
  await page.locator('.connections button[title="demo~scratch"]').click();
  await expect(command).toHaveValue('second draft');
  await page.reload();
  await expect(command).toHaveValue('');
});

test('copy feedback follows refreshed output even when the byte cursor stays the same', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const reads = ['old', 'new', 'end'];
  await page.route('**/api/rpc', (route) =>
    route.fulfill({
      json: {
        ok: true,
        result: { ...state.operations[0], cursor: 3, output: reads.shift(), truncated: false },
      },
    }),
  );
  await page.addInitScript(() => {
    navigator.clipboard.writeText = async (text) => {
      if (text === 'old')
        await new Promise<void>((resolve) =>
          window.addEventListener('finish-copy', () => resolve(), { once: true }),
        );
    };
  });
  await page.goto('/');
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  const copy = page.getByRole('button', { name: '复制已加载输出' });
  const feedback = page.getByText('已复制当前已加载的输出。');
  const refresh = page.getByRole('button', { name: '刷新操作结果' });
  await copy.click();
  await expect(copy).toBeDisabled();
  await refresh.click();
  await expect(page.locator('.result pre')).toHaveText('new');
  await expect(copy).toBeEnabled();
  await copy.click();
  await expect(feedback).toBeVisible();
  await refresh.click();
  await expect(page.locator('.result pre')).toHaveText('end');
  await page.evaluate(() => window.dispatchEvent(new Event('finish-copy')));
  await expect(feedback).toBeHidden();
});

test('refresh reads operation history and does not submit a command', async ({ page, request }) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const requests: string[] = [];
  await page.route('**/api/rpc', (route) => {
    requests.push(route.request().postDataJSON().action);
    return route.fulfill({
      json: {
        ok: true,
        result: {
          ...state.operations[0],
          output: 'read ' + requests.length,
          cursor: 6,
          truncated: false,
        },
      },
    });
  });
  await page.goto('/');
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  await page.getByRole('button', { name: '刷新操作结果' }).click();
  await expect(page.locator('.result pre')).toHaveText('read 2');
  await expect(page.locator('.history > button')).toHaveAttribute('aria-pressed', 'true');
  expect(requests).toEqual(['operation_read', 'operation_read']);
  await page.getByLabel('命令', { exact: true }).fill('unsubmitted draft');
  const collapse = page.getByRole('button', { name: '收起当前结果' });
  await collapse.press('Enter');
  const row = page.locator('.history > button');
  await expect(row).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.result pre')).toHaveText('read 3');
  await expect(page.locator('.result strong')).toBeFocused();
  await page.getByLabel('筛选最近操作').fill('no matches');
  await collapse.press('Enter');
  await expect(page.getByLabel('命令', { exact: true })).toBeFocused();
  await page.getByLabel('筛选最近操作').clear();
  expect(requests).toEqual(['operation_read', 'operation_read', 'operation_read']);
  await expect(page.locator('.result')).toHaveCount(0);
  await expect(page.getByLabel('命令', { exact: true })).toHaveValue('unsubmitted draft');
  await expect(page.locator('.history > button')).toHaveCount(1);
});

test('a delayed history read respects focus moved to another control', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  await page.route('**/api/rpc', async (route) => {
    await page.getByLabel('筛选最近操作').focus();
    await route.fulfill({
      json: {
        ok: true,
        result: { ...state.operations[0], output: 'read', cursor: 4, truncated: false },
      },
    });
  });
  await page.goto('/');
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').press('Enter');
  await expect(page.locator('.result pre')).toHaveText('read');
  await expect(page.getByLabel('筛选最近操作')).toBeFocused();
});

test('a stalled result poll cannot overlap or revive a closed result', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const pending = Promise.withResolvers<void>();
  const actions: string[] = [];
  await page.route('**/api/rpc', async (route) => {
    const { action } = route.request().postDataJSON();
    actions.push(action);
    if (action === 'operation_wait') await pending.promise;
    const result = {
      ...state.operations[0],
      status: 'running',
      output: 'done',
      cursor: 4,
      truncated: false,
    };
    await route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  await page.clock.install();
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  await expect(page.locator('.result strong')).toContainText('执行中');
  try {
    await page.clock.fastForward(2100);
    await expect.poll(() => actions.length).toBe(2);
    await page.clock.runFor(8100);
    await page.getByRole('button', { name: '收起当前结果' }).click();
  } finally {
    pending.resolve();
  }
  await page.clock.runFor(4100);
  await expect(page.locator('.result')).toHaveCount(0);
  expect(actions).toEqual(['operation_read', 'operation_wait']);
});

test('a failed poll preserves the last known status and offers a read-only recovery', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  let reads = 0;
  await page.route('**/api/rpc', (route) => {
    if (route.request().postDataJSON().action === 'operation_wait') return route.abort();
    reads++;
    return route.fulfill({
      json: {
        ok: true,
        result: {
          ...state.operations[0],
          status: reads === 1 ? 'running' : 'completed',
          output: 'observed',
          cursor: 8,
          truncated: false,
        },
      },
    });
  });
  await page.goto('/');
  await page.clock.install();
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  await expect(page.locator('.result strong')).toContainText('执行中');
  await page.clock.fastForward(2200);
  await expect(page.getByText('暂时无法获取最新状态。', { exact: false })).toBeVisible();
  await expect(page.locator('.result strong')).toContainText('执行中');
  await page.getByRole('button', { name: '刷新操作结果' }).click();
  await expect(page.locator('.result strong')).toContainText('已完成');
});

test('reopening history after a failed poll resumes observation without rerunning', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const actions: string[] = [];
  await page.route('**/api/rpc', (route) => {
    const { action } = route.request().postDataJSON();
    actions.push(action);
    if (action === 'operation_wait' && actions.length === 2) return route.abort();
    const result = {
      ...state.operations[0],
      status: action === 'operation_wait' ? 'completed' : 'running',
      output: 'observed',
      cursor: 8,
      truncated: false,
    };
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  await page.clock.install();
  await page.getByText('最近操作 (1)', { exact: true }).click();
  const entry = page.locator('.history > button');
  const warning = page.getByText('暂时无法获取最新状态。', { exact: false });
  await entry.click();
  await expect(page.locator('.result strong')).toContainText('执行中');
  await page.clock.fastForward(2200);
  await expect(warning).toBeVisible();
  await page.getByRole('button', { name: '收起当前结果' }).click();
  await entry.click();
  await expect(page.locator('.result strong')).toContainText('执行中');
  await expect(warning).toBeHidden();
  await page.clock.fastForward(2200);
  await expect(page.locator('.result strong')).toContainText('已完成');
  expect(actions).toEqual(['operation_read', 'operation_wait', 'operation_read', 'operation_wait']);
});

test('late compact status snapshots do not erase a loaded output page', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const base = { ...state.operations[0], status: 'running' };
  await page.route('**/api/rpc', (route) => {
    const { args, action } = route.request().postDataJSON();
    const result =
      args?.cursor === 5
        ? { ...base, output: ' world', cursor: 11, truncated: false }
        : {
            ...base,
            status: action === 'operation_wait' ? 'completed' : 'running',
            output: 'hello',
            cursor: 5,
            truncated: true,
          };
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  await page.clock.install();
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  await page.getByRole('button', { name: '读取后续输出' }).click();
  await expect(page.locator('.result pre')).toHaveText('hello world');
  await page.clock.fastForward(2200);
  await expect(page.locator('.result strong')).toContainText('已完成');
  await expect(page.locator('.result pre')).toHaveText('hello world');
  await page.getByRole('button', { name: '刷新操作结果' }).click();
  await expect(page.locator('.result pre')).toHaveText('hello world');
});

test('reusing an asset name for a different IP does not restore the old draft', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  await page.goto('/');
  const command = page.getByLabel('命令', { exact: true });
  await command.fill('draft for the old host');
  state.config.assets[0].ip = '192.0.2.80';
  await page.getByRole('button', { name: '重新连接' }).click();
  await expect(page.locator('.session-heading')).toContainText('192.0.2.80');
  await expect(command).toHaveValue('');
});

test('missing execution results warn without retrying or masking a pending connection', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  const session = { ...state.sessions[0], status: 'needs_attention' };
  const stale = {
    ...operations(1)[0],
    command: 'fixture',
    output: 'wrong',
    cursor: 5,
    truncated: false,
  };
  const replies = [
    undefined,
    { status: 'completed' },
    stale,
    { ...stale, requestId: 'previous' },
    { status: session.status, session },
  ];
  const actions: string[] = [];
  await page.routeWebSocket(/.*/, () => {});
  await page.route('**/api/rpc', (route) => {
    actions.push(route.request().postDataJSON().action);
    return route.fulfill({ json: { ok: true, result: replies.shift() } });
  });
  await page.goto('/?asset=demo');
  await page.getByLabel('命令', { exact: true }).fill('fixture');
  await page.getByText('高级选项', { exact: true }).click();
  await page.getByRole('checkbox', { name: '独立子 Shell' }).check();
  const run = page.getByRole('button', { name: '执行并获取结果' });
  for (const message of [...Array(4).fill('不要直接重跑'), '需要人工完成连接：待人工处理']) {
    await run.click();
    const alert = page.getByRole('alert').filter({ hasText: message });
    await expect(alert).toBeVisible();
    await alert.getByRole('button', { name: '关闭' }).click();
  }
  await expect(page.locator('.result')).toHaveCount(0);
  expect(actions).toEqual(Array(5).fill('subshell_exec'));
});

test('lost execution replies warn against retrying but preserve explicit rejections', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  const actions: string[] = [];
  await page.routeWebSocket(/.*/, () => {});
  await page.route('**/api/rpc', (route) => {
    actions.push(route.request().postDataJSON().action);
    if (actions.length === 1) return route.abort();
    if (actions.length === 2) return route.fulfill({ status: 502, body: 'Bad Gateway' });
    return route.fulfill({
      json: { ok: false, error: { code: 'BUSY', message: '连接已被占用。' } },
    });
  });
  await page.goto('/?asset=demo');
  await page.getByLabel('命令', { exact: true }).fill('fixture');
  await page.getByText('高级选项', { exact: true }).click();
  await page.getByRole('checkbox', { name: '独立子 Shell' }).check();
  const run = page.getByRole('button', { name: '执行并获取结果' });
  for (const reason of ['无法连接本机后台', '本机后台返回异常', '连接已被占用']) {
    await run.click();
    const alert = page.getByRole('alert').filter({ hasText: reason });
    await expect(alert).toBeVisible();
    if (reason === '连接已被占用') await expect(alert).not.toContainText('不要直接重跑');
    else await expect(alert).toContainText('先查看操作历史，不要直接重跑');
    await alert.getByRole('button', { name: '关闭' }).click();
  }
  expect(actions).toEqual(Array(3).fill('subshell_exec'));
});

test('two activation events before rerender submit only one takeover request', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  let submitted = 0;
  await page.route('**/api/rpc', (route) => {
    submitted++;
    return route.fulfill({ json: { ok: true, result: { lease: { token: 'fixture-only' } } } });
  });
  await page.goto('/');
  const takeover = page.getByRole('button', { name: '接管终端', exact: true });
  await takeover.evaluate((button) => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await expect(page.getByRole('button', { name: '释放', exact: true })).toBeEnabled();
  expect(submitted).toBe(1);
});

test('a malformed operation response cannot erase the currently displayed output', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  let valid = true;
  await page.route('**/api/rpc', (route) =>
    route.fulfill({
      json: {
        ok: true,
        result: valid
          ? { ...state.operations[0], output: 'retained', cursor: 8, truncated: false }
          : { id: 'wrong-operation' },
      },
    }),
  );
  await page.goto('/');
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  await expect(page.locator('.result pre')).toHaveText('retained');
  valid = false;
  await page.getByRole('button', { name: '刷新操作结果' }).click();
  await expect(page.getByText('收到无效的操作结果，已保留之前的内容。')).toBeVisible();
  await expect(page.locator('.result pre')).toHaveText('retained');
});

test('dismissing a running result aborts its pending status request', async ({ page, request }) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/rpc', async (route) => {
    if (route.request().postDataJSON().action === 'operation_wait') await wait;
    await route
      .fulfill({
        json: {
          ok: true,
          result: {
            ...state.operations[0],
            status: 'running',
            output: 'working',
            cursor: 7,
            truncated: false,
          },
        },
      })
      .catch(() => {});
  });
  try {
    await page.goto('/');
    await page.clock.install();
    await page.getByText('最近操作 (1)', { exact: true }).click();
    await page.locator('.history > button').click();
    await expect(page.locator('.result pre')).toHaveText('working');
    const poll = page.waitForRequest((r) => r.postDataJSON()?.action === 'operation_wait');
    await page.clock.fastForward(2200);
    await poll;
    const aborted = page.waitForEvent('requestfailed', {
      predicate: (r) => r.postDataJSON()?.action === 'operation_wait',
    });
    await page.getByRole('button', { name: '收起当前结果' }).click();
    await aborted;
    await expect(page.locator('.result')).toHaveCount(0);
  } finally {
    release();
  }
});

test('terminal accepts valid output after malformed frames', async ({ page, request }) => {
  await workspace(page, request);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.routeWebSocket('**/terminal/demo', (socket) => {
    socket.send('{malformed');
    socket.send(JSON.stringify({ type: 'output', text: 12 }));
    socket.send(JSON.stringify({ type: 'snapshot', text: 'terminal is still usable' }));
  });
  await page.goto('/');
  await expect(page.getByTestId('terminal')).toContainText('terminal is still usable');
  expect(errors).toEqual([]);
});

test('a stalled terminal handshake retries without waiting for a close event', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.clock.install();
  await page.addInitScript(() => {
    let attempts = 0;
    window.WebSocket = new Proxy(window.WebSocket, {
      construct(target, args) {
        if (!String(args[0]).endsWith('/terminal/demo')) return Reflect.construct(target, args);
        document.body.dataset.attempts = String(++attempts);
        if (attempts === 1) {
          return {
            readyState: target.CONNECTING,
            close() {
              document.body.dataset.cancelled = 'yes';
            },
          };
        }
        const socket = {
          readyState: target.OPEN,
          send() {},
          close() {},
          onopen: () => {},
          onmessage: (_event: MessageEvent) => {},
        };
        queueMicrotask(() => {
          socket.onopen();
          const data = JSON.stringify({ type: 'snapshot', text: 'monitor resumed' });
          socket.onmessage(new MessageEvent('message', { data }));
        });
        return socket;
      },
    });
  });
  await page.goto('/');
  const body = page.locator('body');
  const status = page.getByRole('status', { name: '终端状态' });
  await expect(status).toHaveText('终端重连中…');
  await expect(body).toHaveAttribute('data-attempts', '1');
  await page.clock.fastForward(15100);
  expect(await body.getAttribute('data-cancelled')).toBe('yes');
  expect(await body.getAttribute('data-attempts')).toBe('1');
  await page.clock.fastForward(1100);
  await expect(page.getByTestId('terminal')).toContainText('monitor resumed');
  await expect(status).toHaveText('只读监控 · 接管后可输入');
  await page.clock.fastForward(16000);
  expect(await body.getAttribute('data-attempts')).toBe('2');
});

test('a rapidly dropping terminal connection backs off its next automatic retry', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.clock.install();
  let connections = 0;
  await page.routeWebSocket('**/terminal/demo', (socket) => {
    connections++;
    void socket.close();
  });
  await page.goto('/');
  await expect.poll(() => connections).toBe(1);
  await page.clock.fastForward(1100);
  await expect.poll(() => connections).toBe(2);
  await page.clock.fastForward(1100);
  expect(connections).toBe(2);
  await page.clock.fastForward(1200);
  await expect.poll(() => connections).toBe(3);
});

test('changing text size preserves the same terminal socket and displayed text', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  let opened = 0;
  await page.routeWebSocket('**/terminal/demo', (socket) => {
    opened++;
    socket.send(JSON.stringify({ type: 'snapshot', text: 'kept on screen' }));
  });
  await page.goto('/');
  const terminal = page.getByTestId('terminal');
  await expect(terminal).toContainText('kept on screen');
  await page.getByLabel('终端字号').selectOption('17');
  await expect(terminal).toHaveAttribute('data-font-size', '17');
  await expect(terminal).toContainText('kept on screen');
  expect(opened).toBe(1);
});

test('only the current lease is renewed once on each visible resume', async ({ page, request }) => {
  await workspace(page, request);
  await page.routeWebSocket(/.*/, () => {});
  await page.addInitScript(() => {
    const original = window.fetch;
    let issued = 0;
    window.fetch = async (input, init) => {
      if (input !== '/api/rpc') return original(input, init);
      const { action, args } = JSON.parse(String(init?.body));
      if (action === 'renew') {
        document.body.dataset.renewed = (document.body.dataset.renewed ?? '') + args.leaseToken;
      }
      return Response.json({
        ok: true,
        result: action === 'takeover' ? { lease: { token: String(++issued) } } : {},
      });
    };
  });
  await page.goto('/');
  const takeover = page.getByRole('button', { name: '接管终端', exact: true });
  const release = page.getByRole('button', { name: '释放', exact: true });
  await takeover.click();
  await release.click();
  await takeover.click();
  await expect(release).toBeEnabled();
  const resume = () =>
    page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      window.dispatchEvent(new Event('online'));
      Reflect.deleteProperty(document, 'hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('pageshow'));
      window.dispatchEvent(new Event('online'));
      return document.body.dataset.renewed;
    });
  expect(await resume()).toBe('222');
  await release.click();
  await expect(takeover).toBeEnabled();
  expect(await resume()).toBe('222');
});

test('terminal sends each size once per lease and resends it on reconnect', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.addInitScript(() => {
    window.ResizeObserver = class extends ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          callback(entries, observer);
          if (entries.some((entry) => entry.target.matches('[data-testid="terminal"]')))
            callback(entries, observer);
        });
      }
    };
  });
  await page.route('**/api/rpc', (route) =>
    route.fulfill({ json: { ok: true, result: { lease: { token: 'fixture-only' } } } }),
  );
  const sizes: number[][] = [];
  let disconnect!: () => Promise<void>;
  await page.routeWebSocket('**/terminal/demo', (socket) => {
    disconnect = () => socket.close();
    socket.onMessage((data) => {
      const frame = JSON.parse(String(data));
      if (frame.type === 'resize') sizes.push([frame.cols, frame.rows]);
    });
  });
  await page.goto('/');
  const takeover = page.getByRole('button', { name: '接管终端', exact: true });
  await takeover.click();
  await expect.poll(() => sizes.length).toBe(1);
  await page.getByTestId('terminal').evaluate((element) => {
    element.style.width = '420px';
  });
  await expect.poll(() => sizes.length).toBeGreaterThanOrEqual(2);
  expect(sizes[1]).not.toEqual(sizes[0]);
  await page.getByRole('button', { name: '释放', exact: true }).click();
  await takeover.click();
  await expect.poll(() => sizes).toEqual([sizes[0], sizes[1], sizes[1]]);
  await disconnect();
  await expect.poll(() => sizes).toEqual([sizes[0], sizes[1], sizes[1], sizes[1]]);
});

test('reselecting history keeps loaded pages only for the same operation', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(2);
  const [first, second] = state.operations;
  const actions: string[] = [];
  await page.route('**/api/rpc', (route) => {
    const { action, args } = route.request().postDataJSON();
    actions.push(action);
    const result =
      args.operationId === second.id
        ? { ...second, output: 'new', cursor: 3, truncated: false }
        : args.cursor === 5
          ? { ...first, output: ' world', cursor: 11, truncated: false }
          : {
              ...first,
              output: 'hello',
              cursor: 5,
              truncated: true,
              message: actions.length > 1 ? 'Updated snapshot' : '',
            };
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  await page.getByText('最近操作 (2)', { exact: true }).click();
  const entries = page.locator('.history > button');
  const more = page.getByRole('button', { name: '读取后续输出' });
  const output = page.locator('.result pre');
  await entries.first().click();
  await more.click();
  await expect(output).toHaveText('hello world');
  await entries.first().click();
  await expect(page.locator('.result')).toContainText('Updated snapshot');
  await expect(output).toHaveText('hello world');
  await expect(more).toBeHidden();
  await entries.nth(1).click();
  await expect(output).toHaveText('new');
  expect(actions).toEqual(Array(4).fill('operation_read'));
});

test('output pagination rejects rewinds and stalls but accepts cleaned pages and EOF', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const pages = [
    { output: 'hello', cursor: 5, truncated: true },
    { output: '', cursor: 4, truncated: false },
    { output: 'hello', cursor: 5, truncated: false },
    { output: '', cursor: 5, truncated: true },
    { output: 'x', cursor: 6, totalBytes: 5, truncated: false },
    { output: 'x', cursor: 6, totalBytes: 7, truncated: false },
    { output: '', cursor: 9, truncated: true },
    { output: '好', cursor: 12, truncated: true },
    { output: '', cursor: 12, truncated: false },
  ];
  const reads: [string, number | undefined][] = [];
  await page.route('**/api/rpc', (route) => {
    const { action, args } = route.request().postDataJSON();
    reads.push([action, args.cursor]);
    const result = { ...state.operations[0], ...pages.shift() };
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  const more = page.getByRole('button', { name: '读取后续输出' });
  const output = page.locator('.result pre');
  const warning = page.getByRole('alert').filter({ hasText: '输出分页异常' });
  for (let i = 0; i < 5; i++) {
    await more.click();
    await expect(warning).toBeVisible();
    await expect(output).toHaveText('hello');
    await warning.getByRole('button', { name: '关闭' }).click();
  }
  const progress = page.locator('.result [role="status"]');
  await expect(progress).toHaveText('已读取 5 字节，仍有后续输出未加载。');
  await more.click();
  await expect(progress).toHaveText('已读取 9 字节，仍有后续输出未加载。');
  await more.click();
  await expect(progress).toHaveText('已读取 12 字节，仍有后续输出未加载。');
  await expect(output).toHaveText('hello好');
  await more.click();
  await expect(more).toBeHidden();
  await expect(output).toHaveText('hello好');
  await expect(warning).toBeHidden();
  expect(reads).toEqual(
    [undefined, 5, 5, 5, 5, 5, 5, 9, 12].map((cursor) => ['operation_read', cursor]),
  );
});

for (const [button, prefix, expected] of [
  ['刷新操作结果', 'hello', 'hello'],
  ['读取后续输出', 'hello', 'hello world'],
  ['读取后续输出', 'hello w', 'hello w'],
]) {
  test(`a delayed running read cannot undo completion: ${button} at ${prefix.length}`, async ({
    page,
    request,
  }) => {
    const state = await workspace(page, request);
    state.operations = operations(1);
    const first = {
      ...state.operations[0],
      status: 'running',
      output: 'hello',
      cursor: 5,
      truncated: true,
    };
    const actions: string[] = [];
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/rpc', async (route) => {
      const { action, args } = route.request().postDataJSON();
      actions.push(action);
      if (actions.length === 2) await delayed;
      const result =
        action === 'operation_wait'
          ? { ...first, status: 'completed', exitCode: 7, output: prefix, cursor: prefix.length }
          : args.cursor === 5
            ? { ...first, output: ' world', cursor: 11, truncated: false }
            : first;
      return route.fulfill({ json: { ok: true, result } });
    });
    await page.goto('/');
    await page.clock.install();
    await page.getByText('最近操作 (1)', { exact: true }).click();
    await page.locator('.history > button').click();
    const refresh = page.getByRole('button', { name: '刷新操作结果' });
    const status = page.locator('.result strong');
    const timing = page.locator('.result .result-time');
    await expect(timing).toContainText('开始时间（本地）');
    await expect(timing).not.toContainText('记录结束');
    await expect(timing).not.toContainText('耗时');
    await page.getByRole('button', { name: button }).click();
    await expect.poll(() => actions.length).toBe(2);
    await page.clock.fastForward(2200);
    await expect(status).toContainText('已完成 · 退出码 7');
    await expect(timing).toContainText('耗时 1.25 秒');
    release();
    await expect(refresh).toBeEnabled();
    await expect(status).toContainText('已完成 · 退出码 7');
    await expect(timing).toContainText('耗时 1.25 秒');
    await expect(timing).toContainText(
      /开始时间（本地）：[^·]+\.000 · 记录结束（本地）：[^·]+\.250/,
    );
    await expect(page.locator('.result pre')).toHaveText(expected);
    await page.clock.fastForward(2200);
    expect(actions).toEqual(['operation_read', 'operation_read', 'operation_wait']);
  });
}

test('history refresh isolates malformed metadata and results from a sibling session', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const replies = [
    { output: 'retained' },
    { output: 'bad', message: { text: 'not a React child' } },
    { output: 'foreign', asset: 'demo~scratch' },
    { output: 'recovered', message: 'fresh result' },
  ];
  const actions: string[] = [];
  await page.route('**/api/rpc', (route) => {
    actions.push(route.request().postDataJSON().action);
    const result = { ...state.operations[0], cursor: 10, truncated: false, ...replies.shift() };
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  const output = page.locator('.result pre');
  const refresh = page.getByRole('button', { name: '刷新操作结果' });
  await expect(output).toHaveText('retained');
  for (let i = 0; i < 2; i++) {
    await refresh.click();
    await expect.poll(() => actions.length).toBe(i + 2);
    await expect(refresh).toBeEnabled();
    await expect(page.getByText('收到无效的操作结果，已保留之前的内容。')).toBeVisible();
    await expect(output).toHaveText('retained');
  }
  await refresh.click();
  await expect(output).toHaveText('recovered');
  await expect(page.locator('.result')).toContainText('fresh result');
  expect(actions).toEqual(Array(4).fill('operation_read'));
});

test('completion exposes output appended after the last loaded page', async ({ page, request }) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const reads: [string, number | undefined][] = [];
  await page.route('**/api/rpc', (route) => {
    const { action, args } = route.request().postDataJSON();
    reads.push([action, args.cursor]);
    const done = action === 'operation_wait' || args.cursor === 11;
    const result = {
      ...state.operations[0],
      status: done ? 'completed' : 'running',
      totalBytes: done ? 14 : 11,
      ...(args.cursor === 11
        ? { output: '好', cursor: 14, truncated: false }
        : args.cursor === 5
          ? { output: ' world', cursor: 11, truncated: false }
          : { output: 'hello', cursor: 5, truncated: true }),
    };
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  await page.clock.install();
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  const more = page.getByRole('button', { name: '读取后续输出' });
  const progress = page.locator('.result [role="status"]');
  await expect(progress).toHaveText('已读取 5 / 11 字节，仍有后续输出未加载。');
  await more.click();
  await expect(more).toBeHidden();
  await expect(progress).toBeHidden();
  await page.clock.fastForward(2200);
  await expect(page.locator('.result strong')).toContainText('已完成');
  await expect(more).toBeVisible();
  await expect(progress).toHaveText('已读取 11 / 14 字节，仍有后续输出未加载。');
  await more.click();
  await expect(progress).toBeHidden();
  await expect(page.locator('.result pre')).toHaveText('hello world好');
  await expect(more).toBeHidden();
  expect(reads).toEqual([
    ['operation_read', undefined],
    ['operation_read', 5],
    ['operation_wait', undefined],
    ['operation_read', 11],
  ]);
});

test('asset keys browse sorted matches without switching until Enter', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.routeWebSocket(/.*/, () => {});
  await page.goto('/?asset=demo');
  await page.getByRole('button', { name: '按名称排序' }).click();
  const search = page.getByLabel('搜索资产');
  await search.fill('fixture');
  const rows = page.locator('.asset-body');
  await expect(rows.locator('strong')).toHaveText(['fixture-2', 'fixture-10']);
  await search.press('ArrowDown');
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(rows.last()).toBeFocused();
  await page.keyboard.press('Home');
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(rows.last()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('fixture');
  await search.press('ArrowUp');
  await expect(rows.last()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(rows.first()).toBeFocused();
  await expect(page.locator('h1')).toHaveText('demo');
  await expect(page.locator('aside input:checked')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(page.locator('h1')).toHaveText('fixture-2');
});

test('asset search keeps editing, IME and empty-result keystrokes local', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.goto('/');
  const search = page.getByLabel('搜索资产');
  await search.fill('fixture');
  await search.press('Home');
  await expect(search).toHaveJSProperty('selectionStart', 0);
  await search.press('End');
  await expect(search).toHaveJSProperty('selectionStart', 7);
  await search.press('Shift+ArrowDown');
  await expect(search).toBeFocused();
  await search.dispatchEvent('keydown', { key: 'ArrowDown', isComposing: true });
  await expect(search).toBeFocused();
  await search.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  await expect(search).toHaveValue('fixture');
  await search.fill('no-match');
  await expect(page.locator('.asset-body')).toHaveCount(0);
  await search.press('ArrowDown');
  await search.press('ArrowUp');
  await expect(search).toBeFocused();
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(page.locator('h1')).toHaveText('demo');
});

test('closed operation history skips rows but keeps filters and expanded pages', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(43);
  await page.goto('/');
  const summary = page.getByText('最近操作 (43)', { exact: true });
  const rows = page.locator('.history > button');
  await expect(summary).toBeVisible();
  await expect(rows).toHaveCount(0);
  await summary.press('Enter');
  const search = page.getByLabel('筛选最近操作');
  await search.fill('fixture-op');
  const sort = page.getByLabel('操作排序');
  await sort.selectOption('oldest');
  await page.getByRole('button', { name: '显示更多操作' }).click();
  await expect(rows).toHaveCount(40);
  const order = await rows.allTextContents();
  await summary.click();
  await expect(rows).toHaveCount(0);
  await summary.press('Enter');
  await expect(summary).toBeFocused();
  await expect(search).toHaveValue('fixture-op');
  await expect(sort).toHaveValue('oldest');
  await expect(rows).toHaveCount(40);
  expect(await rows.allTextContents()).toEqual(order);
});

test('expanding history moves focus to the first new row even on the last page', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(43);
  await page.goto('/');
  await page.getByText('最近操作 (43)', { exact: true }).click();
  const more = page.getByRole('button', { name: '显示更多操作' });
  const rows = page.locator('.history > button');
  for (const index of [20, 40]) {
    await more.press('Enter');
    await expect(rows.nth(index)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(rows.nth(index + 1)).toBeFocused();
  }
  await expect(more).toHaveCount(0);
  await page.getByLabel('筛选最近操作').fill('fixture');
  await expect(rows).toHaveCount(20);
  await expect(page.getByLabel('筛选最近操作')).toBeFocused();
});

test('terminal text size survives reload but ignores unsupported saved values', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.routeWebSocket('**/terminal/**', () => {});
  await page.goto('/');
  const size = page.getByLabel('终端字号');
  const terminal = page.getByTestId('terminal');
  await size.selectOption('19');
  await expect(terminal).toHaveAttribute('data-font-size', '19');
  await page.reload();
  await expect(size).toHaveValue('19');
  await expect(terminal).toHaveAttribute('data-font-size', '19');
  await page.evaluate(() => localStorage.setItem('aiterm:terminalFont', '999'));
  await page.reload();
  await expect(size).toHaveValue('13');
  await expect(terminal).toHaveAttribute('data-font-size', '13');
});

test('terminal text size remains adjustable without browser storage', async ({ page, request }) => {
  await workspace(page, request);
  await page.routeWebSocket('**/terminal/**', () => {});
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new DOMException('Storage disabled', 'SecurityError');
      },
    });
  });
  await page.goto('/');
  const size = page.getByLabel('终端字号');
  await expect(size).toHaveValue('13');
  await size.selectOption('15');
  await expect(page.getByTestId('terminal')).toHaveAttribute('data-font-size', '15');
});

test('discard hidden checks without losing the visible batch or changing the filter', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.goto('/');
  const demo = page.getByRole('checkbox', { name: '选择 demo', exact: true });
  const other = page.getByRole('checkbox', { name: '选择 fixture-2' });
  await demo.check();
  await other.check();
  const search = page.getByLabel('搜索资产');
  await search.fill('fixture');
  await page.getByRole('button', { name: '取消隐藏项勾选 (1)' }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('fixture');
  await expect(other).toBeChecked();
  await search.clear();
  await expect(demo).not.toBeChecked();
  await expect(other).toBeChecked();
  await expect(page.getByRole('button', { name: '串行登录 (1)' })).toBeEnabled();
});

test('connected filter opens a live sibling and excludes offline batch selections', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.sessions[0].connected = false;
  state.sessions[0].status = 'disconnected';
  await page.routeWebSocket(/.*/, () => {});
  await page.goto('/');
  await page.getByRole('checkbox', { name: '选择 fixture-2' }).check();
  await page.getByRole('button', { name: '已连接', exact: true }).click();
  await expect(page.locator('.asset-body strong')).toHaveText(['demo']);
  await expect(page.getByRole('button', { name: '串行登录 (0)' })).toBeDisabled();
  await page.locator('.asset-body').click();
  await expect(page.locator('h1')).toHaveText('demo~scratch');
  await page.getByLabel('搜索资产').fill('fixture-2');
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(page.getByRole('checkbox', { name: '选择 fixture-2' })).toBeChecked();
});

test('result details identify long historical commands without changing the draft', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(2).map((op, i) => ({
    ...op,
    command: '# ' + 'x'.repeat(110) + '\necho ' + i,
    cwd: '/srv/' + i,
  }));
  const actions: string[] = [];
  await page.route('**/api/rpc', (route) => {
    const { action, args } = route.request().postDataJSON();
    actions.push(action);
    const op = state.operations.find((item: { id: string }) => item.id === args.operationId);
    return route.fulfill({
      json: { ok: true, result: { ...op, output: '', cursor: 0, truncated: false } },
    });
  });
  await page.goto('/');
  const draft = page.getByLabel('命令', { exact: true });
  await draft.fill('not executed');
  await page.getByText('最近操作 (2)', { exact: true }).click();
  for (const i of [1, 0]) {
    const row = page.locator('.history > button').nth(i);
    await expect(row.locator('.history-command')).toContainText('echo ' + i);
    await row.click();
    await expect(page.locator('.result small')).toHaveText(state.operations[i].id);
    const details = page.locator('.result details');
    await expect(details.locator('code')).toBeHidden();
    await details.getByText('查看本次操作的完整命令').click();
    await expect(details.locator('code')).toHaveJSProperty(
      'textContent',
      state.operations[i].command,
    );
    await expect(details).toContainText('工作目录：/srv/' + i);
    await expect(draft).toHaveValue('not executed');
  }
  expect(actions).toEqual(['operation_read', 'operation_read']);
});

test('recover a lost reply by exact request ID, not the newest identical command', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  const rows = operations(2).map((row) => ({ ...row, command: 'fixture' }));
  state.operations = [rows[0]];
  const actions: string[] = [];
  await page.routeWebSocket(/.*/, () => {});
  await page.route('**/api/rpc', (route) => {
    const { action, args } = route.request().postDataJSON();
    actions.push(action);
    if (action === 'subshell_exec') {
      state.operations = [rows[0], { ...rows[1], requestId: args.requestId }];
      return route.abort();
    }
    expect(args.operationId).toBe(rows[1].id);
    return route.fulfill({
      json: {
        ok: true,
        result: { ...state.operations[1], output: 'found', cursor: 5, truncated: false },
      },
    });
  });
  await page.goto('/?asset=demo');
  await page.getByLabel('命令', { exact: true }).fill('fixture');
  await page.getByText('高级选项', { exact: true }).click();
  await page.getByRole('checkbox', { name: '独立子 Shell' }).check();
  await page.getByRole('button', { name: '执行并获取结果' }).click();
  await expect(page.getByRole('alert')).toContainText('不要直接重跑');
  await page.getByRole('button', { name: '重新连接' }).click();
  const recover = page.getByRole('button', { name: '读取未确认操作 fixture-op-1' });
  await expect(page.getByRole('button', { name: '复制请求编号' })).toBeVisible();
  await expect(page.locator('.command-panel')).toContainText(
    '请求编号：' + state.operations[1].requestId,
  );
  await recover.click();
  await expect(page.locator('.result pre')).toHaveText('found');
  await expect(recover).toBeHidden();
  expect(actions).toEqual(['subshell_exec', 'operation_read']);
});

test('paging moves focus by a screen of matches without opening or selecting assets', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  for (let i = 0; i < 24; i++) {
    const name = 'group-' + i;
    state.config.assets.push({ ...state.config.assets[0], name });
    state.sessions.push({ asset: name, ip: state.config.assets[0].ip, status: 'disconnected' });
  }
  await page.routeWebSocket(/.*/, () => {});
  await page.goto('/?asset=demo');
  const search = page.getByLabel('搜索资产');
  await search.fill('group-');
  const rows = page.locator('.asset-body');
  await expect(rows).toHaveCount(24);
  for (const width of [1280, 650]) {
    await page.setViewportSize({ width, height: 800 });
    await search.press('ArrowDown');
    await page.keyboard.press('PageDown');
    const index = await rows.evaluateAll((items) => items.indexOf(document.activeElement!));
    expect(index).toBeGreaterThan(1);
    expect(index).toBeLessThan(23);
    await page.keyboard.press('PageUp');
    await expect(rows.first()).toBeFocused();
    await page.keyboard.press('End');
    await page.keyboard.press('PageDown');
    await expect(rows.last()).toBeFocused();
  }
  await expect(page.locator('h1')).toHaveText('demo');
  await expect(page.locator('aside input:checked')).toHaveCount(0);
});

test('oversized commands and directories stay intact and block execution until corrected', async ({
  page,
  request,
}) => {
  await workspace(page, request);
  await page.routeWebSocket(/.*/, () => {});
  await page.goto('/?asset=demo');
  await page.getByText('高级选项', { exact: true }).click();
  await page.getByRole('checkbox', { name: '独立子 Shell' }).check();
  const command = page.getByLabel('命令', { exact: true });
  const cwd = page.getByLabel('工作目录', { exact: true });
  const run = page.getByRole('button', { name: '执行并获取结果' });
  const script = '#'.repeat(65534) + '🌲';
  const path = '/' + 'a'.repeat(4095);
  await command.fill(script + 'x');
  await expect(command).toHaveValue(script + 'x');
  await expect(command).toHaveAccessibleDescription(/命令过长（65537 \/ 65536）/);
  await expect(run).toBeDisabled();
  await cwd.fill(path + 'x');
  await command.fill(script);
  await expect(command).toHaveAttribute('aria-invalid', 'false');
  await expect(cwd).toHaveValue(path + 'x');
  await expect(cwd).toHaveAccessibleDescription(/工作目录过长（4097 \/ 4096）/);
  await expect(run).toBeDisabled();
  await cwd.fill(path);
  await expect(run).toBeEnabled();
  await expect(page.getByText(/草稿未截断/)).toHaveCount(0);
});

test('reconnecting SSH requires confirmation for the selected shell', async ({ page, request }) => {
  const state = await workspace(page, request);
  state.portal[state.config.assets[0].bastion] = {
    status: 'logged_in',
    url: 'https://example.invalid',
  };
  await page.routeWebSocket(/.*/, () => {});
  const reconnects: string[] = [];
  await page.route('**/api/rpc', (route) => {
    const { action, args } = route.request().postDataJSON();
    if (action === 'reconnect') reconnects.push(args.asset);
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/?asset=demo~scratch');
  const reconnect = page.getByRole('button', { name: '重连', exact: true });
  let warning = '';
  page.once('dialog', (dialog) => {
    warning = dialog.message();
    return dialog.dismiss();
  });
  await reconnect.click();
  expect(warning).toContain('demo~scratch');
  expect(warning).toContain('结束当前 Shell');
  expect(reconnects).toEqual([]);
  page.once('dialog', (dialog) => dialog.accept());
  await reconnect.click();
  await expect.poll(() => reconnects).toEqual(['demo~scratch']);
});

test('late clipboard feedback stays with the original connection', async ({ page, request }) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const result = { ...state.operations[0], output: '', truncated: false, cursor: 0 };
  await page.route('**/api/rpc', (route) => route.fulfill({ json: { ok: true, result } }));
  await page.goto('/');
  await page.evaluate(() => {
    navigator.clipboard.writeText = () =>
      new Promise<void>((resolve) =>
        window.addEventListener('finish-copy', () => resolve(), { once: true }),
      );
  });
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  await page.getByText('查看本次操作的完整命令').click();
  await expect(page.getByRole('button', { name: '复制工作目录' })).toHaveCount(0);
  await page.getByRole('button', { name: '复制完整命令' }).click();
  await page.locator('.connections button[title="demo~scratch"]').click();
  await expect(page.locator('h1')).toHaveText('demo~scratch');
  await page.evaluate(async () => {
    window.dispatchEvent(new Event('finish-copy'));
    await new Promise(requestAnimationFrame);
  });
  await expect(page.getByText('已复制完整命令。')).toHaveCount(0);
});

test('jump between loaded output edges without fetching a truncated page', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const output = 'log entry\n'.repeat(200);
  const result = { ...state.operations[0], output, cursor: output.length, truncated: true };
  let reads = 0;
  await page.route('**/api/rpc', (route) => {
    reads++;
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  const log = page.getByRole('region', { name: '操作输出' });
  await page.getByRole('button', { name: '已加载输出末尾' }).click();
  expect(
    await log.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
  ).toBeLessThanOrEqual(1);
  await page.getByRole('button', { name: '输出开头' }).click();
  expect(await log.evaluate((el) => el.scrollTop)).toBe(0);
  expect(reads).toBe(1);
});

test('find literal text only in loaded output and navigate without reading more', async ({
  page,
  request,
}) => {
  const state = await workspace(page, request);
  state.operations = operations(1);
  const output = 'first [.*]\n' + 'log entry\n'.repeat(200) + 'last [.*]';
  const result = { ...state.operations[0], output, cursor: output.length, truncated: true };
  let reads = 0;
  await page.route('**/api/rpc', (route) => {
    reads++;
    return route.fulfill({ json: { ok: true, result } });
  });
  await page.goto('/');
  await page.getByText('最近操作 (1)', { exact: true }).click();
  await page.locator('.history > button').click();
  const log = page.getByRole('region', { name: '操作输出' });
  const search = page.getByRole('searchbox', { name: '查找已加载输出' });
  await search.fill('[.*]');
  await expect(log.locator('mark')).toHaveText('[.*]');
  await search.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
  await expect(page.getByRole('button', { name: '上一个匹配' })).toBeDisabled();
  await search.press('Enter');
  await expect(page.getByRole('button', { name: '下一个匹配' })).toBeDisabled();
  expect(await log.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await search.press('Shift+Enter');
  expect(await log.evaluate((el) => el.scrollTop)).toBe(0);
  await search.fill('absent');
  await expect(page.getByText('已加载输出中未找到匹配。')).toBeVisible();
  await search.fill('');
  await expect(log.locator('mark')).toHaveCount(0);
  expect(await log.textContent()).toBe(output);
  expect(reads).toBe(1);
});
