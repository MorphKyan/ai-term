import { routeWorkspaceEvents } from './workspace-events';
import { selectedTab } from './selected-tab';
import { test, expect, type Page } from '@playwright/test';

async function mockSessions(
  page: Page,
  keys: string[],
  accounts: Record<string, string> = {},
  secondBastion = false,
) {
  const ip = '192.0.2.1';
  const state = {
    config: {
      bastions: [{ id: 'fixture', name: 'Fixture', host: ip }],
      assets: [{ name: keys[0], ip, bastion: 'fixture' }],
      leaseSeconds: 300,
      maxSshConnections: 4,
      port: 8766,
    },
    configRevision: '0'.repeat(64),
    sessions: keys.map((asset) => ({
      asset,
      ip,
      status: 'ready',
      connected: true,
      connectedUsername: Object.hasOwn(accounts, asset) ? accounts[asset] : undefined,
    })),
    operations: [],
    batches: [],
    portal: { fixture: { status: 'logged_in', url: 'https://example.invalid' } },
    portalCredentials: {},
  };

  if (secondBastion) {
    state.config.bastions.push({ id: 'backup', name: 'Fixture', host: '192.0.2.2' });
    state.config.assets.push({ name: 'replica', ip, bastion: 'backup' });
  }
  await page.routeWebSocket(/.*/, () => {});
  await routeWorkspaceEvents(page, state);
}

test('search previews and opens the exact sibling ahead of a longer connection key', async ({
  page,
}) => {
  await mockSessions(page, ['demo', 'demo~logs', 'demo~log']);
  await page.goto('/?asset=demo');
  const search = page.getByLabel('搜索资产');
  await search.fill('demo~log');
  await expect(page.locator('.asset-target')).toHaveText('打开 demo~log');
  await search.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(selectedTab(page)).toHaveAttribute('title', 'demo~log');
});

for (const navigation of ['stay', 'switch', 'return'] as const) {
  test(`pending new SSH respects session navigation: ${navigation}`, async ({ page }) => {
    await mockSessions(page, ['demo', 'demo~other']);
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
    if (navigation === 'return')
      await page.locator('.connection-list button[title="demo"]').click();
    pending.resolve();
    await expect(create).toBeEnabled();
    const expected =
      navigation === 'stay' ? args.asset : navigation === 'switch' ? 'demo~other' : 'demo';
    await expect(selectedTab(page)).toHaveAttribute('title', expected);
    await expect(page).toHaveURL((url) => url.searchParams.get('asset') === expected);
  });
}

test('SSH tabs distinguish the observed account from other shells before switching', async ({
  page,
}) => {
  await mockSessions(page, ['demo', 'demo~ops', 'demo~unknown'], {
    demo: 'reader',
    'demo~ops': 'operator',
  });
  await page.goto('/?asset=demo');
  const cards = page.locator('.connection-list');
  await expect(cards.locator('button[title="demo"]')).toContainText('账号：reader');
  await expect(cards.locator('button[title="demo~ops"]')).toContainText('账号：operator');
  await expect(cards.locator('button[title="demo~unknown"]')).not.toContainText('账号：');
  await expect(selectedTab(page)).toHaveAttribute('title', 'demo');
});

test('a connection named constructor stays read-only before takeover and after release', async ({
  page,
}) => {
  await mockSessions(page, ['constructor']);
  await page.route('**/api/rpc', (route) =>
    route.fulfill({ json: { ok: true, result: { lease: { token: 'fixture-only' } } } }),
  );
  await page.goto('/?asset=constructor');
  const release = page.getByRole('button', { name: '释放', exact: true });
  await expect(selectedTab(page)).toHaveAttribute('title', 'constructor');
  await expect(release).toBeDisabled();
  await page.getByRole('button', { name: '接管终端' }).click();
  await release.click();
  await expect(release).toBeDisabled();
  await expect(page.getByRole('button', { name: '接管终端' })).toBeEnabled();
});

test('account search previews and opens the exact live account, not a prefix', async ({ page }) => {
  await mockSessions(page, ['demo', 'demo~logs'], { demo: 'reader2', 'demo~logs': 'reader' });
  await page.goto('/?asset=demo');
  const row = page.locator('.asset-body');
  await page.getByLabel('搜索资产').fill(' reader ');
  await expect(row.locator('.asset-target')).toHaveText('打开 demo~logs');
  await expect(row).toContainText('当前账号：reader');
  await expect(row).not.toContainText('reader2');
  await row.click();
  await expect(selectedTab(page)).toHaveAttribute('title', 'demo~logs');
});

test('equal IPs and duplicate bastion names still identify the route before and after selection', async ({
  page,
}) => {
  await mockSessions(page, ['demo'], {}, true);
  await page.goto('/?asset=demo');
  const heading = page.locator('.terminal-title');
  await expect(heading).toContainText('Fixture（fixture）');
  await page.getByLabel('搜索资产').fill('backup');
  const row = page.locator('.asset-body');
  await expect(row).toContainText('Fixture（backup）');
  await row.click();
  await expect(heading).toContainText('Fixture（backup）');
  await expect(heading).not.toContainText('Fixture（fixture）');
});

test('a blocked URL update does not close the workspace or prevent the next selection', async ({
  page,
}) => {
  await mockSessions(page, ['demo', 'demo~logs', 'demo~other']);
  await page.goto('/?asset=demo&view=full#shell');
  const cards = page.locator('.connection-list');
  await expect(cards).toBeVisible();
  await page.evaluate(() => {
    const original = history.replaceState;
    history.replaceState = () => {
      history.replaceState = original;
      throw new DOMException('History update rate limited', 'SecurityError');
    };
  });
  await cards.locator('[title="demo~logs"]').click();
  await expect(selectedTab(page)).toHaveAttribute('title', 'demo~logs');
  await cards.locator('[title="demo~other"]').click();
  await expect(selectedTab(page)).toHaveAttribute('title', 'demo~other');
  await expect(page).toHaveURL('/?asset=demo%7Eother&view=full#shell');
});

test('bastion filter scopes search and batch selection without switching sessions', async ({
  page,
}) => {
  await mockSessions(page, ['demo'], {}, true);
  await page.goto('/?asset=demo');
  const filter = page.getByLabel('按堡垒机筛选资产');
  await page.getByRole('button', { name: '全选', exact: true }).click();
  await filter.selectOption({ label: 'Fixture（backup）' });
  await expect(page.locator('.asset-body strong')).toHaveText(['replica']);
  await expect(selectedTab(page)).toHaveAttribute('title', 'demo');
  await expect(page.getByText('另有 1 个已选资产被筛选隐藏，不会加入本批。')).toBeVisible();
  await expect(page.getByRole('button', { name: '串行登录 (1)' })).toBeEnabled();
  const hidden = page.getByRole('list', { name: '隐藏的已选资产' });
  await expect(hidden).toBeHidden();
  await page.getByText('查看隐藏的已选资产').click();
  await expect(hidden.getByRole('listitem')).toHaveText(['demo']);
  await page.getByLabel('搜索资产').fill('demo');
  await expect(hidden.getByRole('listitem')).toHaveText(['demo', 'replica']);
  await expect(page.locator('.asset-body')).toHaveCount(0);
  await page.getByRole('button', { name: '显示当前资产' }).click();
  await expect(hidden).toHaveCount(0);
  await expect(filter).toHaveValue('');
  await expect(page.locator('.asset-body strong')).toHaveText(['demo', 'replica']);
  await expect(page.getByRole('button', { name: '串行登录 (2)' })).toBeEnabled();
});

test('clear matching filters restores the inventory and focus without losing selection or sort', async ({
  page,
}) => {
  await mockSessions(page, ['demo', 'demo~logs'], {}, true);
  await page.goto('/?asset=demo~logs');
  const search = page.getByLabel('搜索资产');
  const reset = page.getByRole('button', { name: '清除筛选' });
  const sort = page.getByRole('button', { name: '按名称排序' });
  await sort.click();
  await expect(reset).toHaveCount(0);
  await page.getByLabel('选择 replica', { exact: true }).check();
  await page.getByLabel('按堡垒机筛选资产').selectOption('fixture');
  await search.fill('demo');
  await expect(page.locator('.asset-body strong')).toHaveText(['demo']);
  const toggles = page.locator('.asset-search button');
  await expect(toggles).toHaveText(['只看收藏', '已连接', '执行中', '占用中']);
  for (const button of await toggles.all()) await button.click();
  await expect(page.locator('.asset-search [aria-pressed="true"]')).toHaveCount(4);
  await page.getByLabel('资产启用状态').selectOption('disabled');
  await reset.press('Enter');
  await expect(page.getByLabel('资产启用状态')).toHaveValue('all');
  await expect(page.locator('.asset-search [aria-pressed="true"]')).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(reset).toHaveCount(0);
  await expect(page.locator('.asset-body strong')).toHaveText(['demo', 'replica']);
  await expect(page.getByLabel('选择 replica', { exact: true })).toBeChecked();
  await expect(sort).toHaveAttribute('aria-pressed', 'true');
  await expect(selectedTab(page)).toHaveAttribute('title', 'demo~logs');
});

test('left and right follow horizontal asset cards without switching sessions', async ({
  page,
}) => {
  await mockSessions(page, ['demo', 'replica'], {}, true);
  await page.setViewportSize({ width: 650, height: 800 });
  await page.goto('/?asset=demo');
  const search = page.getByLabel('搜索资产');
  const cards = page.locator('.asset-body');
  await search.press('ArrowRight');
  await expect(search).toBeFocused();
  await search.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  await expect(cards.last()).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(cards.first()).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.keyboard.press('ArrowRight');
  await expect(cards.first()).toBeFocused();
  await expect(selectedTab(page)).toHaveAttribute('title', 'demo');
  await expect(page.locator('aside input:checked')).toHaveCount(0);
});

test('name sorting survives reload without restoring filters or batch selections', async ({
  page,
}) => {
  await mockSessions(page, ['zulu', 'replica'], {}, true);
  await page.goto('/?asset=zulu');
  const sort = page.getByRole('button', { name: '按名称排序' });
  const names = page.locator('.asset-body strong');
  const check = page.getByLabel('选择 replica', { exact: true });
  await expect(names).toHaveText(['zulu', 'replica']);
  await sort.click();
  await check.check();
  await page.getByLabel('搜索资产').fill('zulu');
  await page.reload();
  await expect(names).toHaveText(['replica', 'zulu']);
  await expect(check).not.toBeChecked();
  await expect(selectedTab(page)).toHaveAttribute('title', 'zulu');
  await sort.click();
  await page.reload();
  await expect(names).toHaveText(['zulu', 'replica']);
});

test('name sorting still works with browser storage disabled', async ({ page }) => {
  await mockSessions(page, ['zulu', 'replica'], {}, true);
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new Error('blocked');
      },
    });
  });
  await page.goto('/?asset=zulu');
  await page.getByRole('button', { name: '按名称排序' }).click();
  await expect(page.locator('.asset-body strong')).toHaveText(['replica', 'zulu']);
});
