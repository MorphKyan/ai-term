import { test, expect, type Page, type APIRequestContext, type Route } from '@playwright/test';

const entries = [
  { name: 'nested', path: '/nested', type: 'directory', size: 0, mtime: 0 },
  {
    name: 'alpha.txt',
    path: '/alpha.txt',
    type: 'file',
    size: 1,
    mtime: 2000,
    mode: 0o100640,
    uid: 0,
    gid: 20,
  },
  { name: 'omega.txt', path: '/omega.txt', type: 'file', size: 2048, mtime: 1000 },
];

async function files(
  page: Page,
  request: APIRequestContext,
  intercept?: (route: Route, action: string, path: string) => Promise<unknown> | undefined,
  expectedCount: number | null = 3,
) {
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
  await page.route('**/api/rpc', (route) =>
    route.fulfill({ json: { ok: true, result: { lease: { token: 'mock-only' } } } }),
  );
  await page.route('**/api/files', (route) => {
    const { action, remotePath } = JSON.parse(
      decodeURIComponent(route.request().headers()['x-file-request']),
    );
    return (
      intercept?.(route, action, remotePath) ??
      route.fulfill({
        json:
          action === 'list' && remotePath === '/'
            ? entries
            : action === 'status' || action === 'list'
              ? []
              : { ok: true },
      })
    );
  });
  await page.goto('/?asset=demo');
  await page.getByRole('button', { name: '接管终端', exact: true }).click();
  const panel = page.getByLabel('SFTP 文件');
  if (expectedCount === null) await expect(panel.getByRole('alert')).toBeVisible();
  else await expect(panel.getByText(`共 ${expectedCount} 项`, { exact: false })).toBeVisible();
  return panel;
}

test('SFTP breadcrumbs jump to ancestors', async ({ page, request }) => {
  const panel = await files(page, request);
  await panel.getByLabel('远程目录').fill('/nested/deep');
  await panel.getByRole('button', { name: '打开', exact: true }).click();
  const nav = panel.getByRole('navigation', { name: '目录导航' });
  await expect(nav.getByRole('button', { name: 'deep', exact: true })).toHaveAttribute(
    'aria-current',
    'location',
  );
  await nav.getByRole('button', { name: 'nested', exact: true }).click();
  await expect(panel.getByLabel('远程目录')).toHaveValue('/nested');
  await panel.getByLabel('远程目录').fill('./other');
  await panel.getByLabel('远程目录').press('Enter');
  await expect(panel.getByLabel('远程目录')).toHaveValue('/nested/other');
  await nav.getByRole('button', { name: '返回上一目录' }).click();
  await expect(panel.getByLabel('远程目录')).toHaveValue('/nested');
  await nav.getByRole('button', { name: '根目录' }).click();
  await expect(panel.getByLabel('远程目录')).toHaveValue('/');
});

test('an unavailable initial root is not a previously visited directory', async ({
  page,
  request,
}) => {
  const panel = await files(
    page,
    request,
    (route, action, path) =>
      action === 'list' && path === '/' ? route.fulfill({ status: 503, json: {} }) : undefined,
    null,
  );
  const input = panel.getByLabel('远程目录');
  const back = panel.getByRole('button', { name: '返回上一目录' });
  await input.fill('/first');
  await input.press('Enter');
  await expect(panel.locator('[aria-current="location"]')).toHaveText('first');
  await expect(back).toHaveCount(0);
  await input.fill('/second');
  await input.press('Enter');
  await expect(back).toHaveAttribute('title', '/first');
  await expect(panel.getByLabel('最近访问的目录')).toHaveCount(0);
});

test('recent directories track only successful visits and reopen fresh listings', async ({
  page,
  request,
}) => {
  const reads: string[] = [];
  const panel = await files(page, request, (route, action, path) => {
    if (action !== 'list') return;
    reads.push(path);
    if (path === '/missing')
      return route.fulfill({ status: 404, json: { error: { message: '目录不存在' } } });
  });
  const input = panel.getByLabel('远程目录');
  const recent = panel.getByLabel('最近访问的目录');
  for (const path of ['/first', '/second', '/third']) {
    await input.fill(path);
    await input.press('Enter');
    await expect(panel.locator('[aria-current="location"]')).toHaveText(path.slice(1));
  }
  await input.fill('/missing');
  await input.press('Enter');
  await expect(panel.getByRole('alert')).toContainText('目录不存在');
  await expect(recent.locator('option')).toHaveText(['最近目录', '/second', '/first', '/']);
  await recent.selectOption('/first');
  await expect(input).toHaveValue('/first');
  await expect(recent.locator('option')).toHaveText(['最近目录', '/third', '/second', '/']);
  expect(reads.slice(-2)).toEqual(['/missing', '/first']);
});

test('a delayed listing updates the confirmed directory without replacing newer typing', async ({
  page,
  request,
}) => {
  const paths: string[] = [];
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const panel = await files(page, request, (route, action, path) => {
    if (action !== 'list') return;
    paths.push(path);
    if (path === '/nested') return held.then(() => route.fulfill({ json: [] }));
  });
  const path = panel.getByLabel('远程目录');
  try {
    await path.fill('./nested');
    await path.press('Enter');
    await expect.poll(() => paths).toEqual(['/', '/nested']);
    await path.fill('other');
    await path.fill('./nested');
  } finally {
    finish();
  }
  await expect(panel.getByText('空目录')).toBeVisible();
  await expect(
    panel
      .getByRole('navigation', { name: '目录导航' })
      .getByRole('button', { name: 'nested', exact: true }),
  ).toHaveAttribute('aria-current', 'location');
  await expect(path).toHaveValue('./nested');
  expect(paths).toEqual(['/', '/nested']);
  await path.press('Enter');
  await expect(path).toHaveValue('/nested/nested');
  expect(paths).toEqual(['/', '/nested', '/nested/nested']);
});

test('size and modified sorting keep folders first and do not fetch again', async ({
  page,
  request,
}) => {
  let lists = 0;
  const panel = await files(page, request, (_, action) => {
    if (action === 'list') lists++;
    return undefined;
  });
  const rows = panel.locator('.file-list > div > :first-child');
  await panel.getByLabel('文件排序').selectOption('size');
  await expect(rows).toHaveText([/nested/, /omega/, /alpha/]);
  await panel.getByLabel('文件排序').selectOption('mtime');
  await expect(rows).toHaveText([/nested/, /alpha/, /omega/]);
  await panel.getByLabel('文件排序').selectOption('oldest');
  await expect(rows).toHaveText([/nested/, /omega/, /alpha/]);
  await panel.getByLabel('文件排序').selectOption('mtime');
  const details = panel.getByLabel('显示详情');
  const metadata = panel.getByText('权限 0640 · UID 0 · GID 20', { exact: false });
  await expect(metadata).toHaveCount(0);
  await details.check();
  await expect(metadata).toBeVisible();
  await expect(panel.getByText(/2048 字节/)).toBeVisible();
  await expect(rows).toHaveText([/nested/, /alpha/, /omega/]);
  await details.uncheck();
  await expect(panel.getByText(/2048 字节/)).toHaveCount(0);
  await expect(metadata).toHaveCount(0);
  expect(lists).toBe(1);
});

test('unknown dates sort last in either direction with natural name ties', async ({
  page,
  request,
}) => {
  const unknown = ['item10', 'item2'].map((name, index) => ({
    ...entries[1],
    name,
    path: '/' + name,
    mtime: index ? 0 : 1e30,
  }));
  const panel = await files(
    page,
    request,
    (route, action) => {
      if (action === 'list') return route.fulfill({ json: [...unknown, ...entries] });
    },
    5,
  );
  const sort = panel.getByLabel('文件排序');
  const rows = panel.locator('.file-list > div > :first-child');
  await sort.selectOption('oldest');
  await expect(rows).toHaveText([/nested/, /omega/, /alpha/, /item2/, /item10/]);
  await sort.selectOption('mtime');
  await expect(rows).toHaveText([/nested/, /alpha/, /omega/, /item2/, /item10/]);
});

test('details reveal long file and directory names without hovering', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const longNames = entries.slice(0, 2).map((entry) => {
    const name = 'x'.repeat(160) + entry.name;
    return { ...entry, name, path: '/' + name };
  });
  const panel = await files(
    page,
    request,
    (route, action) => (action === 'list' ? route.fulfill({ json: longNames }) : undefined),
    2,
  );
  const names = panel.locator('.file-list > div > :first-child');
  const clipped = () =>
    names.evaluateAll((items) => items.map((item) => item.scrollWidth > item.clientWidth));
  await expect(names).toHaveCount(2);
  expect(await clipped()).toEqual([true, true]);
  await panel.getByLabel('显示详情').check();
  expect(await clipped()).toEqual([false, false]);
  await panel.getByLabel('显示详情').uncheck();
  expect(await clipped()).toEqual([true, true]);
});

test('type and name filters compose without hiding original totals', async ({ page, request }) => {
  const panel = await files(page, request);
  await panel.getByLabel('文件类型').selectOption('file');
  await panel.getByLabel('筛选当前目录文件').fill('omega');
  await expect(panel.locator('.file-list > div')).toHaveCount(1);
  await expect(panel.getByText('共 3 项 · 匹配 1 项 · 匹配文件合计 2.0 KiB')).toBeVisible();
  await panel.getByLabel('筛选当前目录文件').fill('alpha');
  await expect(panel.getByText('匹配文件合计 1 B')).toBeVisible();
});

test('a typed search keeps names paired with rows after a type or sort change', async ({
  page,
  request,
}) => {
  const panel = await files(page, request);
  const input = panel.getByLabel('筛选当前目录文件');
  const kind = panel.getByLabel('文件类型');
  const rows = panel.locator('.file-name');
  await input.pressSequentially('AlP');
  await expect(rows).toHaveText([/alpha.txt/]);
  await panel.getByLabel('文件排序').selectOption('size');
  await expect(rows).toHaveText([/alpha.txt/]);
  await kind.selectOption('directory');
  await expect(rows).toHaveCount(0);
  await kind.selectOption('file');
  await expect(rows).toHaveText([/alpha.txt/]);
  await input.fill('  OMEGA ');
  await expect(rows).toHaveText([/omega.txt/]);
  await input.clear();
  await expect(rows).toHaveText([/omega.txt/, /alpha.txt/]);
});

test('only a confirmed directory change resets both SFTP filters but not sorting', async ({
  page,
  request,
}) => {
  const panel = await files(page, request, (route, action, path) => {
    if (action !== 'list') return;
    if (path === '/missing')
      return route.fulfill({ status: 404, json: { error: { message: '目录不存在' } } });
    if (path === '/nested')
      return route.fulfill({ json: [{ ...entries[0], name: 'child', path: '/nested/child' }] });
  });
  const type = panel.getByLabel('文件类型');
  const filter = panel.getByLabel('筛选当前目录文件');
  const sort = panel.getByLabel('文件排序');
  const path = panel.getByLabel('远程目录');
  await sort.selectOption('size');
  await type.selectOption('file');
  await filter.fill('omega');
  await path.fill('/missing');
  await path.press('Enter');
  await expect(panel.getByRole('alert')).toHaveText('目录不存在');
  await expect(type).toHaveValue('file');
  await expect(filter).toHaveValue('omega');

  await path.fill('/nested/..');
  await path.press('Enter');
  await expect(path).toHaveValue('/');
  await expect(type).toHaveValue('file');
  await expect(filter).toHaveValue('omega');

  await path.fill('/nested');
  await path.press('Enter');
  await expect(filter).toHaveValue('');
  await expect(type).toHaveValue('all');
  await expect(sort).toHaveValue('size');
  await expect(panel.getByTitle('child')).toBeVisible();
});

test('refresh updates a sorted, filtered directory and both totals together', async ({
  page,
  request,
}) => {
  let current = entries;
  const panel = await files(page, request, (route, action) =>
    action === 'list' ? route.fulfill({ json: current }) : undefined,
  );
  await panel.getByLabel('文件排序').selectOption('size');
  await panel.getByLabel('筛选当前目录文件').fill('.TXT');
  const rows = panel.locator('.file-name');
  await expect(rows).toHaveText([/omega.txt/, /alpha.txt/]);
  current = [
    { ...entries[1], size: 32 },
    { ...entries[2], size: 8 },
    { ...entries[2], name: 'hidden', path: '/hidden' },
  ];
  await panel.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(rows).toHaveText([/alpha.txt/, /omega.txt/]);
  await expect(
    panel.getByText('0 个目录 · 3 个文件 · 共 3 项 · 匹配 2 项 · 匹配文件合计 40 B'),
  ).toBeVisible();
});

test('copy directory copies the confirmed path, not a typed unsaved path', async ({
  page,
  request,
}) => {
  const panel = await files(page, request);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await panel.getByLabel('远程目录').fill('/not-opened');
  await panel.getByRole('button', { name: '复制目录' }).click();
  await expect(panel.getByText('已复制当前目录。')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('/');
});

for (const next of ['navigation', 'a newer file copy']) {
  test('late directory clipboard feedback is ignored after ' + next, async ({ page, request }) => {
    const panel = await files(page, request);
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        value: (path: string) =>
          path !== '/'
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                window.addEventListener('finish-copy', () => resolve(), { once: true });
              }),
      });
    });
    await panel.getByRole('button', { name: '复制目录' }).click();
    const fileNotice = panel.getByText('已复制文件路径。');
    if (next === 'navigation') {
      await panel.getByLabel('远程目录').fill('/nested');
      await panel.getByLabel('远程目录').press('Enter');
      await expect(
        panel
          .getByRole('navigation', { name: '目录导航' })
          .getByRole('button', { name: 'nested', exact: true }),
      ).toHaveAttribute('aria-current', 'location');
    } else {
      await panel.getByRole('button', { name: '复制路径 alpha.txt' }).click();
      await expect(fileNotice).toBeVisible();
    }
    await page.evaluate(() => {
      window.dispatchEvent(new Event('finish-copy'));
      return new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });
    await expect(panel.getByText('已复制当前目录。')).toHaveCount(0);
    if (next !== 'navigation') await expect(fileNotice).toBeVisible();
  });
}

test('download accepts binary payloads but never saves a proxy HTML page', async ({
  page,
  request,
}) => {
  const panel = await files(page, request, (route, action, path) =>
    action === 'download'
      ? path === '/alpha.txt'
        ? route.fulfill({ contentType: 'text/html', body: 'not a file' })
        : route.fulfill({ contentType: 'application/octet-stream', body: 'valid file' })
      : undefined,
  );
  await panel.getByRole('button', { name: '下载 alpha.txt' }).click();
  await expect(panel.getByRole('alert')).toHaveText('未收到有效文件，请检查连接后重试。');
  const downloaded = page.waitForEvent('download');
  await panel.getByRole('button', { name: '下载 omega.txt' }).click();
  expect((await downloaded).suggestedFilename()).toBe('omega.txt');
});

test('an upload is not reported as failed just because the directory refresh fails', async ({
  page,
  request,
}) => {
  let sent = 0;
  const reads: string[] = [];
  const panel = await files(page, request, (route, action, path) => {
    if (action === 'list') reads.push(path);
    if (action === 'upload') {
      sent++;
      return route.fulfill({ json: { ok: true } });
    }
    return action === 'list' && reads.length === 2 ? route.fulfill({ status: 502 }) : undefined;
  });
  await panel
    .locator('input[type=file]')
    .setInputFiles({ name: 'new.txt', mimeType: 'text/plain', buffer: Buffer.from('mock') });
  await expect(panel.getByText('待上传：new.txt → /')).toBeVisible();
  expect(sent).toBe(0);
  await panel.getByRole('button', { name: '确认上传' }).click();
  await expect(panel.getByText('new.txt 已上传，但目录未刷新。', { exact: false })).toBeVisible();
  const retry = panel.getByRole('button', { name: '重试读取目录：/', exact: true });
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(panel.getByText('new.txt 已上传。', { exact: true })).toBeVisible();
  expect(reads).toEqual(['/', '/', '/']);
  expect(sent).toBe(1);
});

test('an empty listing is stale after an upload until a read confirms the contents', async ({
  page,
  request,
}) => {
  let reads = 0;
  let uploads = 0;
  const panel = await files(
    page,
    request,
    (route, action) => {
      if (action === 'upload') uploads++;
      if (action !== 'list') return;
      reads++;
      if (reads === 1) return route.fulfill({ json: [] });
      if (reads === 2) return route.fulfill({ status: 502 });
    },
    0,
  );
  const empty = panel.getByText('空目录', { exact: true });
  await expect(empty).toBeVisible();
  await panel
    .locator('input[type=file]')
    .setInputFiles({ name: 'alpha.txt', mimeType: 'text/plain', buffer: Buffer.from('a') });
  await panel.getByRole('button', { name: '确认上传' }).click();
  const retry = panel.getByRole('button', { name: '重试读取目录：/' });
  await expect(retry).toBeVisible();
  await expect(empty).toHaveCount(0);
  await expect(panel.getByText('共 0 项')).toHaveCount(0);
  await retry.click();
  await expect(panel.getByRole('button', { name: '下载 alpha.txt' })).toBeVisible();
  await expect(panel.getByText('共 3 项')).toBeVisible();
  expect(uploads).toBe(1);
});

test('opening a remote editor requires the explicit Edit button', async ({ page, request }) => {
  let editRequests = 0;
  let statusAfterEdit = 0;
  const panel = await files(page, request, (route, action) => {
    if (action === 'status' && editRequests) statusAfterEdit++;
    if (action === 'edit') {
      editRequests++;
      return route.fulfill({ json: { file: 'mock' } });
    }
    return undefined;
  });
  await panel.locator('.file-name').getByText('alpha.txt', { exact: false }).click();
  expect(editRequests).toBe(0);
  await panel.getByRole('button', { name: '编辑 alpha.txt' }).click();
  await expect.poll(() => editRequests).toBe(1);
  await expect.poll(() => statusAfterEdit).toBe(1);
});

test('collapsing SFTP pauses status requests and expanding refreshes once', async ({
  page,
  request,
}) => {
  let count = 0;
  await page.clock.install();
  const panel = await files(page, request, (_, action) => {
    if (action === 'status') count++;
    return undefined;
  });
  await expect.poll(() => count).toBe(1);
  await panel.getByRole('button', { name: '收起文件面板' }).click();
  await page.clock.fastForward(6000);
  expect(count).toBe(1);
  await page.getByRole('button', { name: 'SFTP ‹' }).click();
  await expect.poll(() => count).toBe(2);
});

test('malformed SFTP data keeps the last valid list and updates status separately', async ({
  page,
  request,
}) => {
  let invalid = false;
  const panel = await files(page, request, (route, action) => {
    if (action === 'status') return route.fulfill({ json: { not: 'an edit list' } });
    if (action === 'list' && invalid) return route.fulfill({ json: [{ name: 'partial' }] });
    return undefined;
  });
  await expect(panel.getByText('暂时无法确认编辑同步状态。')).toBeVisible();
  invalid = true;
  await panel.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(panel.getByRole('alert')).toHaveText('目录数据无效，已保留上次读取的内容。');
  await expect(panel.getByRole('button', { name: '编辑 alpha.txt' })).toBeVisible();
});

for (const invalid of ['duplicate', 'noncanonical', 'blank status']) {
  test(
    'invalid edit refresh keeps the last confirmed rows: ' + invalid,
    async ({ page, request }) => {
      const edit = { remotePath: '/alpha.txt', file: 'fixture', status: '监听中' };
      const replacement =
        invalid === 'duplicate'
          ? [edit, { ...edit, status: '已同步' }]
          : invalid === 'noncanonical'
            ? [{ ...edit, remotePath: '/nested/../other.txt' }]
            : [{ ...edit, status: ' ' }];
      let refresh = false;
      const panel = await files(page, request, (route, action) => {
        if (action === 'status') return route.fulfill({ json: refresh ? replacement : [edit] });
      });
      const stop = panel.getByRole('button', { name: '停止同步' });
      await expect(stop).toHaveCount(1);
      refresh = true;
      await panel.getByRole('button', { name: '收起文件面板' }).click();
      await page.getByRole('button', { name: 'SFTP ‹' }).click();
      await expect(panel.getByText('暂时无法确认编辑同步状态。')).toBeVisible();
      await expect(stop).toHaveCount(1);
      await expect(panel.locator('footer')).toContainText('/alpha.txt · 监听中');
    },
  );
}

test('upload labels reveal invisible characters while sending the exact selected name', async ({
  page,
  request,
}) => {
  const pending = Promise.withResolvers<void>();
  const uploads: string[] = [];
  const panel = await files(page, request, async (route, action, path) => {
    if (action === 'upload') {
      uploads.push(path);
      await pending.promise;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: action === 'list' && path === '/' ? entries : [] });
  });
  const directory = '/reports  2026';
  const input = panel.getByLabel('远程目录');
  await input.fill(directory);
  await input.press('Enter');
  await expect(panel.getByText('空目录', { exact: true })).toBeVisible();
  const name = 'report\u202etxt.log';
  const file = { name, mimeType: 'text/plain', buffer: Buffer.from('fixture') };
  const picker = panel.locator('input[type=file]');
  const escaped = '"report\\u202etxt.log"';
  await picker.setInputFiles([file, file]);
  await expect(panel.getByRole('alert')).toContainText('文件名重复：' + escaped);
  await picker.setInputFiles([file]);
  await expect(panel.locator('.upload-preview')).toContainText(escaped + ' → /"reports␣␣2026"');
  try {
    await panel.getByRole('button', { name: '确认上传' }).click();
    await expect(panel.getByRole('status')).toContainText('个文件：' + escaped);
    await expect.poll(() => uploads).toEqual([directory + '/' + name]);
  } finally {
    pending.resolve();
  }
  await expect(panel.getByText(escaped + ' 已上传。')).toBeVisible();
});

test('a large upload preview keeps all names reachable without displacing the listing', async ({
  page,
  request,
}) => {
  const panel = await files(page, request);
  const picker = panel.locator('input[type=file]');
  await picker.evaluate((input: HTMLInputElement) => {
    const dt = new DataTransfer();
    for (let i = 0; i < 512; i++) dt.items.add(new File([], 'fixture-' + i + '.txt'));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect(panel.getByText('待上传：512 个文件 → /')).toBeVisible();
  const names = panel.getByRole('region', { name: '待上传的文件名' });
  await expect(names).toContainText('fixture-510.txt、fixture-511.txt');
  expect(await names.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await names.press('End');
  await expect.poll(() => names.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(panel.locator('.file-list')).toBeVisible();
  await expect(panel.getByRole('button', { name: '确认上传' })).toBeEnabled();
  await panel.getByRole('button', { name: '取消上传' }).click();
  await expect(names).toHaveCount(0);
});

test('a file without a single basename blocks the whole selection', async ({ page, request }) => {
  const panel = await files(page, request);
  const picker = panel.locator('input[type=file]');
  await picker.evaluate((input: HTMLInputElement) => {
    const transfer = new DataTransfer();
    for (const name of ['report.txt', '..']) transfer.items.add(new File(['mock'], name));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect(panel.getByRole('button', { name: '确认上传' })).toBeDisabled();
  await expect(panel.getByRole('alert')).toContainText('文件名无效');
});

test('duplicate upload names block the entire batch until files are reselected', async ({
  page,
  request,
}) => {
  const uploads: string[] = [];
  const panel = await files(page, request, (_route, action, path) => {
    if (action === 'upload') uploads.push(path);
    return undefined;
  });
  const picker = panel.locator('input[type=file]');
  const file = (name: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.from('mock') });
  await picker.setInputFiles([file('a.txt'), file('b.txt'), file('a.txt')]);
  await expect(panel.getByRole('alert')).toContainText('文件名重复：a.txt');
  const confirm = panel.getByRole('button', { name: '确认上传' });
  await expect(confirm).toBeDisabled();
  await picker.setInputFiles([file('a.txt'), file('A.txt')]);
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await confirm.click();
  await expect(panel.getByText('2 个文件已上传。')).toBeVisible();
  expect(uploads).toEqual(['/a.txt', '/A.txt']);
});

for (const partial of [true, false]) {
  test(`an ambiguous upload reply never advances the batch (partial=${partial})`, async ({
    page,
    request,
  }) => {
    const uploads: string[] = [];
    const panel = await files(page, request, (route, action, path) => {
      if (action !== 'upload') return;
      uploads.push(path);
      return route.fulfill(
        partial
          ? { status: 206, json: { ok: true } }
          : { json: { ok: true, error: { message: 'unexpected' } } },
      );
    });
    await panel.locator('input[type=file]').setInputFiles(
      ['one', 'two'].map((name) => ({
        name,
        mimeType: 'text/plain',
        buffer: Buffer.from('fixture'),
      })),
    );
    await panel.getByRole('button', { name: '确认上传' }).click();
    await expect(panel.getByText('已确认上传 0/2 个。', { exact: false })).toBeVisible();
    expect(uploads).toEqual(['/one']);
  });
}

test('a batch stops on an unconfirmed upload and reports what was completed', async ({
  page,
  request,
}) => {
  const uploads: string[] = [];
  const panel = await files(page, request, (route, action, path) => {
    if (action !== 'upload') return undefined;
    uploads.push(path);
    return route.fulfill(path === '/second.txt' ? { status: 502 } : { json: { ok: true } });
  });
  await panel.locator('input[type=file]').setInputFiles(
    ['first', 'second', 'third'].map((name) => ({
      name: name + '.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(name),
    })),
  );
  await panel.getByRole('button', { name: '确认上传' }).click();
  await expect(panel.getByText('已确认上传 1/3 个。', { exact: false })).toBeVisible();
  expect(uploads).toEqual(['/first.txt', '/second.txt']);
});

for (const confirmed of [true, false]) {
  test(
    'stopping a batch waits for the current upload: ' + (confirmed ? 'confirmed' : 'unknown'),
    async ({ page, request }) => {
      const uploads: string[] = [];
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const panel = await files(page, request, (route, action, path) => {
        if (action !== 'upload') return undefined;
        uploads.push(path);
        if (path !== '/second.txt') return undefined;
        return held.then(() => route.fulfill({ json: { ok: confirmed } }));
      });
      const start = async (names: string[]) => {
        await panel.locator('input[type=file]').setInputFiles(
          names.map((name) => ({
            name: name + '.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from(name),
          })),
        );
        await panel.getByRole('button', { name: '确认上传' }).click();
      };
      try {
        await start(['first', 'second', 'third']);
        await expect.poll(() => uploads.length).toBe(2);
        const progress = panel.getByRole('status').filter({ hasText: '正在上传第' });
        await expect(progress).toHaveText('正在上传第 2/3 个文件：second.txt（6 B）');
        await panel.getByRole('button', { name: '当前文件结束后停止上传' }).click();
        await expect(
          panel.getByText('正在等待当前文件的上传结果，不再上传剩余文件。'),
        ).toBeVisible();
        await expect(progress).toHaveCount(0);
        await expect(panel.getByRole('button', { name: '选择上传文件' })).toBeDisabled();
      } finally {
        finish();
      }
      await expect(
        panel.getByText(
          confirmed
            ? '已确认上传 2/3 个，已停止上传剩余文件。'
            : '已确认上传 1/3 个。second.txt 未确认',
          { exact: false },
        ),
      ).toBeVisible();
      await expect(panel.getByRole('button', { name: '选择上传文件' })).toBeEnabled();
      expect(uploads).toEqual(['/first.txt', '/second.txt']);
      await start(['next', 'last']);
      await expect(panel.getByText('2 个文件已上传。')).toBeVisible();
      expect(uploads).toEqual(['/first.txt', '/second.txt', '/next.txt', '/last.txt']);
    },
  );
}

test('a collapsed file panel shows last-known edit activity', async ({ page, request }) => {
  const panel = await files(page, request, (route, action) =>
    action === 'status'
      ? route.fulfill({
          json: [{ remotePath: '/alpha.txt', file: 'fixture local file', status: '监听中' }],
        })
      : undefined,
  );
  await expect(panel.getByText('监听中', { exact: false })).toBeVisible();
  await panel.getByRole('button', { name: '收起文件面板' }).click();
  await expect(page.getByRole('button', { name: 'SFTP ‹ · 上次检查：1 项编辑' })).toBeVisible();
});

test('canceling the unsynced edit warning does not send a stop request', async ({
  page,
  request,
}) => {
  let stops = 0;
  const panel = await files(page, request, (route, action) => {
    if (action === 'stop') stops++;
    return action === 'status'
      ? route.fulfill({ json: [{ remotePath: '/alpha.txt', file: 'fixture', status: '待同步' }] })
      : undefined;
  });
  await expect(panel.getByText('待同步', { exact: false })).toBeVisible();
  page.once('dialog', (dialog) => dialog.dismiss());
  await panel.getByRole('button', { name: '停止同步' }).click();
  expect(stops).toBe(0);
});

test('releasing the owning session stops a queued batch before its next upload', async ({
  page,
  request,
}) => {
  const uploads: string[] = [];
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const panel = await files(page, request, (route, action, path) => {
    if (action !== 'upload') return undefined;
    uploads.push(path);
    return held.then(() => route.fulfill({ json: { ok: true } })).catch(() => undefined);
  });
  try {
    await panel.locator('input[type=file]').setInputFiles(
      ['first', 'second'].map((name) => ({
        name: name + '.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from(name),
      })),
    );
    await panel.getByRole('button', { name: '确认上传' }).click();
    await expect.poll(() => uploads.length).toBe(1);
    const failed = page.waitForEvent('requestfailed', {
      predicate: (r) =>
        r.url().endsWith('/api/files') &&
        Boolean(r.headers()['x-file-request']?.includes('upload')),
    });
    await page.getByRole('button', { name: '释放', exact: true }).click();
    await failed;
    await expect(panel).toBeHidden();
    expect(uploads).toEqual(['/first.txt']);
  } finally {
    finish();
  }
});

for (const pending of ['list', 'list with newer typing', 'edit'] as const) {
  test(
    'relogin resumes the last confirmed directory during pending ' + pending,
    async ({ page, request }) => {
      const state = await (await request.get('/api/state')).json();
      const id = state.config.assets[0].bastion;
      state.portal[id] = { status: 'logged_in', url: 'https://portal.example.test' };
      await page.route('**/api/events', (route) =>
        route.fulfill({
          contentType: 'text/event-stream',
          body: 'retry: 150\ndata: ' + JSON.stringify(state) + '\n\n',
        }),
      );
      await page.route('**/api/rpc', (route) =>
        route.fulfill({ json: { ok: true, result: { lease: { token: 'mock-only' } } } }),
      );

      const actions: string[] = [];
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await page.route('**/api/files', async (route) => {
        const { action, remotePath } = JSON.parse(
          decodeURIComponent(route.request().headers()['x-file-request']),
        );
        if (action === 'status') return route.fulfill({ json: [] });
        actions.push(action + ':' + remotePath);
        if (remotePath === '/unconfirmed' || action === 'edit') {
          await held;
          return route
            .fulfill(
              action === 'edit'
                ? { status: 409, json: { error: { message: '编辑未完成' } } }
                : { json: [] },
            )
            .catch(() => undefined);
        }
        const name = actions.length > 2 ? 'fresh.txt' : 'alpha.txt';
        return route.fulfill({ json: [{ ...entries[1], name, path: '/restored/' + name }] });
      });
      await page.goto('/?asset=demo');
      await page.getByRole('button', { name: '接管终端', exact: true }).click();
      const panel = page.getByLabel('SFTP 文件');
      await panel.getByLabel('远程目录').fill('/restored');
      await panel.getByRole('button', { name: '打开', exact: true }).click();
      await expect(
        panel
          .getByRole('navigation', { name: '目录导航' })
          .getByRole('button', { name: 'restored', exact: true }),
      ).toHaveAttribute('aria-current', 'location');

      await panel.getByLabel('文件类型').selectOption('file');
      await panel.getByLabel('筛选当前目录文件').fill('.txt');
      try {
        if (pending !== 'edit') {
          await panel.getByLabel('远程目录').fill('/unconfirmed');
          await panel.getByRole('button', { name: '打开', exact: true }).click();
        } else {
          await panel.getByLabel('远程目录').fill('/draft');
          await panel.getByRole('button', { name: '编辑 alpha.txt' }).click();
        }
        await expect.poll(() => actions.length).toBe(3);
        if (pending === 'list with newer typing') await panel.getByLabel('远程目录').fill('/draft');
        state.portal[id] = { status: 'logged_out', url: 'https://portal.example.test' };
        await expect(panel.getByText('登录门户以连接 SFTP')).toBeVisible();
        state.portal[id] = { status: 'logged_in', url: 'https://portal.example.test' };

        await expect(panel.getByLabel('远程目录')).toBeVisible();
        if (pending === 'edit') {
          await expect(panel.getByText('正在打开…')).toBeVisible();
          expect(actions).toHaveLength(3);
          finish();
        }
        await expect(panel.getByRole('button', { name: '编辑 fresh.txt' })).toBeEnabled();
        if (pending === 'edit') await expect(panel.getByRole('alert')).toHaveText('编辑未完成');
        else await expect(panel.getByRole('alert')).toHaveCount(0);
        await expect(panel.getByLabel('远程目录')).toHaveValue(
          pending === 'list' ? '/restored' : '/draft',
        );
        await expect(panel.getByLabel('筛选当前目录文件')).toHaveValue('.txt');
        await expect(panel.getByLabel('文件类型')).toHaveValue('file');
        expect(actions).toEqual([
          'list:/',
          'list:/restored',
          pending === 'edit' ? 'edit:/restored/alpha.txt' : 'list:/unconfirmed',
          'list:/restored',
        ]);
      } finally {
        finish();
      }
    },
  );
}

test('copying a file path sends no edit or download request', async ({ page, request }) => {
  const actions: string[] = [];
  const panel = await files(page, request, (_, action) => {
    actions.push(action);
    return undefined;
  });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await panel.getByRole('button', { name: '复制路径 alpha.txt' }).click();
  await expect(panel.getByText('已复制文件路径。')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('/alpha.txt');
  expect(actions.every((action) => ['list', 'status'].includes(action))).toBe(true);
});

test('large directories show a limited set of rows but search the whole listing', async ({
  page,
  request,
}) => {
  const entries = Array.from({ length: 125 }, (_, i) => ({
    name: 'file-' + i,
    path: '/file-' + i,
    type: 'file',
    size: i,
    mtime: 0,
  }));
  const panel = await files(
    page,
    request,
    (route, action) => (action === 'list' ? route.fulfill({ json: entries }) : undefined),
    125,
  );
  await expect(panel.locator('.file-list > div')).toHaveCount(100);
  const filter = panel.getByLabel('筛选当前目录文件');
  await filter.fill('file-124');
  await expect(panel.locator('.file-list > div')).toHaveCount(1);
  await expect(panel.getByRole('button', { name: '下载 file-124', exact: true })).toBeVisible();
  await filter.clear();
  await panel.getByRole('button', { name: '显示更多文件（100/125）' }).press('Enter');
  await expect(panel.locator('.file-list > div')).toHaveCount(125);
  await expect(panel.locator('.file-list > div').nth(100)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button', { name: '复制路径 file-100', exact: true })).toBeFocused();
});

for (const confirmed of [true, false]) {
  test(
    'a ' +
      (confirmed ? 'confirmed' : 'pending verification') +
      ' upload keeps its original destination after navigation',
    async ({ page, request }) => {
      const actions: string[] = [];
      const panel = await files(page, request, (route, action, path) => {
        if (action !== 'status') actions.push(action + ':' + path);
        if (action === 'upload') return route.fulfill({ json: { ok: confirmed } });
      });
      await panel.getByLabel('远程目录').fill('/nested');
      await panel.getByRole('button', { name: '打开', exact: true }).click();
      const nav = panel.getByRole('navigation', { name: '目录导航' });
      await expect(nav.getByRole('button', { name: 'nested', exact: true })).toHaveAttribute(
        'aria-current',
        'location',
      );
      await panel.locator('input[type=file]').setInputFiles({
        name: 'new.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('mock'),
      });
      await panel.getByRole('button', { name: '根目录' }).click();
      await expect(panel.getByLabel('远程目录')).toHaveValue('/');
      await panel.getByRole('button', { name: '确认上传' }).click();
      const result = panel.getByRole('status').filter({ hasText: '上传目标：/nested' });
      await expect(result).toContainText(confirmed ? 'new.txt 已上传' : 'new.txt 未确认');
      await expect(panel.getByLabel('远程目录')).toHaveValue('/');
      const open = panel.getByRole('button', { name: '查看上传目录' });
      await open.click();
      await expect(open).toHaveCount(0);
      await expect(panel.getByLabel('远程目录')).toHaveValue('/nested');
      expect(actions).toEqual([
        'list:/',
        'list:/nested',
        'list:/',
        'upload:/nested/new.txt',
        'list:/nested',
      ]);
    },
  );
}

test('refresh lists the confirmed directory without discarding a path draft', async ({
  page,
  request,
}) => {
  const paths: string[] = [];
  const panel = await files(page, request, (route, action, path) => {
    if (action !== 'list') return;
    paths.push(path);
    if (paths.length === 2) return route.fulfill({ json: [] });
  });
  const path = panel.getByLabel('远程目录');
  await path.fill('./nested');
  await panel.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(panel.getByText('空目录')).toBeVisible();
  await expect(path).toHaveValue('./nested');
  await path.press('Enter');
  await expect(path).toHaveValue('/nested');
  await path.fill('/unfinished');
  await path.dispatchEvent('keydown', { key: 'Escape', keyCode: 229 });
  await expect(path).toHaveValue('/unfinished');
  await path.press('Escape');
  await expect(path).toHaveValue('/nested');
  expect(paths).toEqual(['/', '/', '/nested']);
});

test('copy a child directory path without navigating or consuming a draft', async ({
  page,
  request,
}) => {
  const actions: string[] = [];
  const panel = await files(page, request, (_, action) => {
    if (action !== 'status') actions.push(action);
    return undefined;
  });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const path = panel.getByLabel('远程目录');
  await path.fill('./next');
  await panel.getByRole('button', { name: '复制路径 nested', exact: true }).click();
  await expect(panel.getByText('已复制目录路径。')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('/nested');
  await expect(path).toHaveValue('./next');
  await expect(panel.getByRole('button', { name: 'nested', exact: true })).toBeEnabled();
  expect(actions).toEqual(['list']);
});

test('retry reads the failed SFTP destination without consuming newer typing', async ({
  page,
  request,
}) => {
  const paths: string[] = [];
  const panel = await files(page, request, (route, action, path) => {
    if (action !== 'list') return;
    paths.push(path);
    if (paths.length === 2)
      return route.fulfill({ status: 503, json: { error: { message: '暂时不可用' } } });
  });
  const path = panel.getByLabel('远程目录');
  await path.fill('./nested');
  await path.press('Enter');
  const retry = panel.getByRole('button', { name: '重试读取目录：/nested' });
  await expect(retry).toBeVisible();
  await expect(panel.getByRole('button', { name: '编辑 alpha.txt' })).toBeVisible();
  await path.fill('/draft');
  await retry.click();
  await expect(panel.getByText('空目录')).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(path).toHaveValue('/draft');
  await path.press('Escape');
  await expect(path).toHaveValue('/nested');
  expect(paths).toEqual(['/', '/nested', '/nested']);
});

test('refresh after failed SFTP navigation keeps the editable destination', async ({
  page,
  request,
}) => {
  const paths: string[] = [];
  const panel = await files(page, request, (route, action, path) => {
    if (action !== 'list') return;
    paths.push(path);
    if (path === '/missing')
      return route.fulfill({ status: 404, json: { error: { message: '目录不存在' } } });
    if (paths.length === 3) return route.fulfill({ json: [entries[0]] });
  });
  const path = panel.getByLabel('远程目录');
  await path.fill('./missing');
  await path.press('Enter');
  await expect(panel.getByRole('alert')).toHaveText('目录不存在');
  await panel.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(panel.getByText('共 1 项', { exact: false })).toBeVisible();
  expect(paths).toEqual(['/', '/missing', '/']);
  await expect(path).toHaveValue('./missing');
  await path.press('Escape');
  await expect(path).toHaveValue('/');
});

test('SFTP rejects partial binary responses but allows complete zero-byte files', async ({
  page,
  request,
}) => {
  const downloads: string[] = [];
  page.on('download', (download) => downloads.push(download.suggestedFilename()));
  const panel = await files(page, request, (route, action, path) => {
    if (action !== 'download') return;
    const contentType = 'application/octet-stream';
    return path === '/alpha.txt'
      ? route.fulfill({
          status: 206,
          headers: { 'Content-Range': 'bytes 0-0/10' },
          contentType,
          body: 'a',
        })
      : route.fulfill({ status: 200, contentType, body: '' });
  });
  await panel.getByRole('button', { name: '下载 alpha.txt' }).click();
  await expect(panel.getByRole('alert')).toHaveText('未收到有效文件，请检查连接后重试。');
  const downloaded = page.waitForEvent('download');
  await panel.getByRole('button', { name: '下载 omega.txt' }).click();
  expect(await (await downloaded).failure()).toBeNull();
  expect(downloads).toEqual(['omega.txt']);
});

test('SFTP preserves scroll on refresh but resets it for a new directory, sort or filter', async ({
  page,
  request,
}) => {
  const panel = await files(
    page,
    request,
    (route, action, path) => {
      if (action !== 'list') return;
      const json = Array.from({ length: 80 }, (_, i) => ({
        ...entries[1],
        name: `item${i}`,
        path: (path === '/' ? '' : path) + '/item' + i,
      }));
      return route.fulfill({ json });
    },
    80,
  );
  const list = panel.locator('.file-list');
  await list.evaluate((el) => el.scrollTo(0, 600));
  await expect(list).toHaveJSProperty('scrollTop', 600);
  const refresh = panel.getByRole('button', { name: '刷新', exact: true });
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(list).toHaveJSProperty('scrollTop', 600);
  for (const change of [
    () => panel.getByLabel('文件排序').selectOption('size'),
    () => panel.getByLabel('文件类型').selectOption('file'),
    () => panel.getByLabel('筛选当前目录文件').fill('item'),
  ]) {
    await change();
    await expect(list).toHaveJSProperty('scrollTop', 0);
    await list.evaluate((el) => el.scrollTo(0, 600));
    await expect(list).toHaveJSProperty('scrollTop', 600);
  }
  const path = panel.getByLabel('远程目录');
  await path.fill('/next');
  await path.press('Enter');
  await expect(panel.getByRole('button', { name: 'next', exact: true })).toBeVisible();
  await expect(list).toHaveJSProperty('scrollTop', 0);
});

test('failed status refresh cannot silently stop a previously clean edit', async ({
  page,
  request,
}) => {
  let unavailable = false;
  const stops: string[] = [];
  const panel = await files(page, request, (route, action, path) => {
    if (action === 'stop') stops.push(path);
    if (action === 'status')
      return unavailable
        ? route.fulfill({ status: 503, json: {} })
        : route.fulfill({
            json: [{ remotePath: '/alpha.txt', file: 'fixture', status: '监听中' }],
          });
  });
  await expect(panel.getByText('监听中', { exact: false })).toBeVisible();
  unavailable = true;
  await panel.getByRole('button', { name: '收起文件面板' }).click();
  await page.getByRole('button', { name: 'SFTP ‹' }).click();
  await expect(panel.getByText('暂时无法确认编辑同步状态。')).toBeVisible();
  const stop = panel.getByRole('button', { name: '停止同步' });
  let warning = '';
  page.once('dialog', async (dialog) => {
    warning = dialog.message();
    await dialog.dismiss();
  });
  await stop.click();
  expect(warning).toContain('/alpha.txt');
  expect(warning).toContain('未同步');
  expect(stops).toEqual([]);
  page.once('dialog', (dialog) => dialog.accept());
  await stop.click();
  await expect.poll(() => stops).toEqual(['/alpha.txt']);
});

for (const stop of ['取消下载', '释放'] as const) {
  test('pending SFTP download is aborted by ' + stop, async ({ page, request }) => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const downloads: string[] = [];
    const panel = await files(page, request, (route, action, path) => {
      if (action !== 'download') return;
      downloads.push(path);
      const send = () => route.fulfill({ contentType: 'application/octet-stream', body: 'file' });
      return path === '/alpha.txt' ? held.then(send).catch(() => undefined) : send();
    });
    try {
      await panel.getByRole('button', { name: '下载 alpha.txt' }).click();
      await expect.poll(() => downloads.length).toBe(1);
      const failed = page.waitForEvent('requestfailed', {
        predicate: (r) =>
          r.url().endsWith('/api/files') &&
          Boolean(r.headers()['x-file-request']?.includes('download')),
      });
      await page.getByRole('button', { name: stop, exact: true }).click();
      await failed;
      if (stop === '释放') {
        await expect(panel).toBeHidden();
        expect(downloads).toEqual(['/alpha.txt']);
        return;
      }
      await expect(panel.getByRole('button', { name: stop })).toBeHidden();
      await expect(panel.getByRole('alert')).toHaveCount(0);
      const next = page.waitForEvent('download');
      await panel.getByRole('button', { name: '下载 omega.txt' }).click();
      expect((await next).suggestedFilename()).toBe('omega.txt');
      expect(downloads).toEqual(['/alpha.txt', '/omega.txt']);
    } finally {
      finish();
    }
  });
}

test('distinguish SFTP links from other read-only entries and combine type with name', async ({
  page,
  request,
}) => {
  const special = ['link', 'other', 'unknown'].map((type) => ({
    ...entries[2],
    type,
    name: type,
    path: '/' + type,
  }));
  const panel = await files(
    page,
    request,
    (route, action) =>
      action === 'list' ? route.fulfill({ json: [...entries, ...special] }) : undefined,
    6,
  );
  await expect(
    panel.getByText('1 个符号链接 · 2 个其他条目 · 共 6 项 · 文件合计 2.0 KiB'),
  ).toBeVisible();
  const rows = panel.locator('.file-list > div');
  const type = panel.getByLabel('文件类型');
  await type.selectOption('link');
  await expect(rows).toHaveText([/link符号链接/]);
  await expect(rows.getByRole('button')).toHaveCount(0);
  await expect(panel.getByText(/文件合计/)).toHaveCount(0);
  await type.selectOption('other');
  await expect(rows).toHaveText([/other其他条目/, /unknown其他条目/]);
  await expect(rows.getByRole('button')).toHaveCount(0);
  await panel.getByLabel('筛选当前目录文件').fill('UNK');
  await expect(rows).toHaveText([/unknown其他条目/]);
});

test('an empty refresh does not hide active file filters or trap future listings', async ({
  page,
  request,
}) => {
  let empty = false;
  const panel = await files(page, request, (route, action) =>
    action === 'list' && empty ? route.fulfill({ json: [] }) : undefined,
  );
  const refresh = panel.getByRole('button', { name: '刷新', exact: true });
  await panel.getByLabel('文件排序').selectOption('size');
  await panel.getByLabel('文件类型').selectOption('file');
  await panel.getByLabel('筛选当前目录文件').fill('alpha');
  empty = true;
  await refresh.click();
  await expect(panel.getByText('空目录', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: '清除文件筛选' }).click();
  await expect(refresh).toBeFocused();
  empty = false;
  await refresh.click();
  await expect(panel.locator('.file-list > div')).toHaveCount(3);
  await expect(panel.getByLabel('文件排序')).toHaveValue('size');
  await expect(panel.getByLabel('文件类型')).toHaveValue('all');
  await expect(panel.getByLabel('筛选当前目录文件')).toHaveValue('');
});

test('clearing combined file filters restores the listing locally and keeps sorting', async ({
  page,
  request,
}) => {
  let reads = 0;
  const panel = await files(page, request, (_, action) => {
    if (action === 'list') reads++;
    return undefined;
  });
  const search = panel.getByLabel('筛选当前目录文件');
  const type = panel.getByLabel('文件类型');
  const sort = panel.getByLabel('文件排序');
  const reset = panel.getByRole('button', { name: '清除文件筛选' });
  await sort.selectOption('size');
  await type.selectOption('directory');
  await search.fill('.txt');
  await expect(panel.getByText('没有匹配的文件或目录')).toBeVisible();
  const initialReads = reads;
  await reset.press('Enter');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(type).toHaveValue('all');
  await expect(sort).toHaveValue('size');
  await expect(panel.locator('.file-list > div')).toHaveCount(3);
  await expect(reset).toHaveCount(0);
  expect(reads).toBe(initialReads);
});

test('a ranged HTTP error cannot confirm edit failure or expose partial details', async ({
  page,
  request,
}) => {
  const panel = await files(page, request, (route, action) =>
    action === 'edit'
      ? route.fulfill({
          status: 409,
          headers: { 'Content-Range': 'bytes 0-15/55' },
          json: { error: { message: 'partial-text' } },
        })
      : undefined,
  );
  await panel.getByRole('button', { name: '编辑 alpha.txt' }).click();
  await expect(panel.getByRole('alert')).toContainText('无法确认编辑器是否已打开');
  await expect(panel.getByText('partial-text')).toHaveCount(0);
});

for (const action of ['edit', 'stop'] as const) {
  test(
    'SFTP reconciles an unconfirmed ' + action + ' without replaying it',
    async ({ page, request }) => {
      const writes: string[] = [];
      const panel = await files(page, request, (route, kind, path) => {
        if (kind === 'status') {
          const active = action === 'edit' ? writes.length > 0 : writes.length === 0;
          return route.fulfill({
            json: active ? [{ remotePath: '/alpha.txt', file: 'fixture', status: '监听中' }] : [],
          });
        }
        if (kind === action) {
          writes.push(path);
          return route.fulfill({ json: action === 'edit' ? { file: '' } : { ok: false } });
        }
      });
      const stop = panel.getByRole('button', { name: '停止同步' });
      if (action === 'edit') await panel.getByRole('button', { name: '编辑 alpha.txt' }).click();
      else await stop.click();
      await expect(panel.getByRole('alert')).toContainText('无法确认');
      await expect(stop).toHaveCount(action === 'edit' ? 1 : 0);
      expect(writes).toEqual(['/alpha.txt']);
    },
  );
}

test('editor labels and stop warning expose direction changes but send the original path', async ({
  page,
  request,
}) => {
  const remotePath = '/sub/report\u202etxt';
  const label = '/sub/"report\\u202etxt"';
  const stops: string[] = [];
  const panel = await files(page, request, (route, action, path) => {
    if (action === 'status')
      return route.fulfill({
        json: [{ remotePath, file: '/local/edit-report\u202etxt', status: '待同步' }],
      });
    if (action === 'stop') stops.push(path);
  });
  const footer = panel.locator('footer');
  await expect(footer.locator('b')).toHaveText(label);
  await expect(footer).toContainText('/local/"edit-report\\u202etxt"');
  let warning = '';
  page.once('dialog', (dialog) => {
    warning = dialog.message();
    return dialog.accept();
  });
  await footer.getByRole('button', { name: '停止同步' }).click();
  expect(warning).toContain(label);
  await expect.poll(() => stops).toEqual([remotePath]);
});

test('retry and back labels expose invisible directory characters without changing the path', async ({
  page,
  request,
}) => {
  const paths: string[] = [];
  const panel = await files(page, request, (route, action, path) => {
    if (action !== 'list') return;
    paths.push(path);
    if (paths.length === 2) return route.fulfill({ status: 503, json: {} });
  });
  const raw = '/a\u202eb/c  d';
  const label = '/"a\\u202eb"/"c␣␣d"';
  const input = panel.getByLabel('远程目录');
  await input.fill('/ignored/../.' + raw);
  await input.press('Enter');
  const retry = panel.getByRole('button', { name: /重试读取目录/ });
  await expect(retry).toHaveText('重试读取目录：' + label);
  await expect(retry).toHaveAttribute('title', label);
  await retry.click();
  await expect(input).toHaveValue(raw);
  await panel.getByRole('button', { name: '根目录' }).click();
  const back = panel.getByRole('button', { name: '返回上一目录' });
  await expect(back).toHaveAttribute('title', label);
  await back.click();
  await expect(input).toHaveValue(raw);
  expect(paths).toEqual(['/', raw, raw, '/', raw]);
});
