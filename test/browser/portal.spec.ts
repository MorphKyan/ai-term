import { expect, test, type Page } from '@playwright/test';

function portalSnapshot(status: 'logged_out' | 'awaiting_code', saved = false) {
  return {
    config: {
      bastions: [{ id: 'demo', name: 'Demo', host: 'portal.example.test' }],
      assets: [{ name: 'local', ip: '192.0.2.1', bastion: 'demo', enabled: false }],
      leaseSeconds: 300,
      maxSshConnections: 1,
      port: 8766,
    },
    configRevision: 'a'.repeat(64),
    sessions: [],
    operations: [],
    batches: [],
    portal: {
      demo: {
        status,
        url: 'https://portal.example.test',
        username: status === 'awaiting_code' ? 'pending-user' : undefined,
      },
    },
    portalCredentials: { demo: saved },
  };
}

async function mockPortal(page: Page, status: 'logged_out' | 'awaiting_code', saved = false) {
  const state = portalSnapshot(status, saved);
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
}

for (const saved of [false, true]) {
  test(`portal login: blank password requires a saved credential (saved=${saved})`, async ({
    page,
  }) => {
    await mockPortal(page, 'logged_out', saved);
    await page.goto('/');
    await page.getByRole('button', { name: '门户未登录' }).click();
    await page.getByLabel('门户用户名').fill('tester');
    const password = page.getByLabel('门户密码');
    const submit = page.getByRole('button', { name: '登录门户' });
    await expect(submit).toBeEnabled({ enabled: saved });
    await password.fill('   ');
    await expect(submit).toBeEnabled({ enabled: saved });
    await password.fill('synthetic');
    await expect(submit).toBeEnabled();
  });
}

for (const scenario of [
  'rejected',
  'edited while pending',
  'service unavailable',
  'validate and trim',
]) {
  test(`portal code: ${scenario}`, async ({ page }) => {
    await mockPortal(page, 'awaiting_code');
    const pending = Promise.withResolvers<void>();
    const error = { code: 'PORTAL_CODE_FAILED', message: '请重新输入验证码' };
    let submissions = 0;
    let receivedCode: unknown;
    await page.route('**/api/rpc', async (route) => {
      if (route.request().postDataJSON().action !== 'portal_code') return route.abort();
      receivedCode = route.request().postDataJSON().args.code;
      submissions++;
      await pending.promise;
      if (scenario === 'service unavailable') return route.abort();
      await route.fulfill({ status: 400, json: { ok: false, error } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: '门户待验证码' }).click();
    const input = page.getByLabel('短信验证码');
    const submit = page.getByRole('button', { name: '提交验证码' });
    if (scenario === 'validate and trim') {
      await expect(input).toHaveAccessibleDescription(/门户账号：\s*pending-user/);
      for (const invalid of ['  ', 'xy', 'mock code', 'mock!', 'x'.repeat(33)]) {
        await input.fill(invalid);
        await expect(input).toHaveAccessibleDescription(/pending-user.*3 至 32 位验证码/);
        await expect(submit).toBeDisabled();
        await input.press('Enter');
      }
      expect(submissions).toBe(0);
      await input.fill('  mOck-7  ');
      await expect(input).toHaveAttribute('aria-invalid', 'false');
    } else {
      await input.fill('mock-old');
    }
    await submit.click();
    await expect(submit).toBeDisabled();
    if (scenario === 'edited while pending') await input.fill('mock-new');
    pending.resolve();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText(
      scenario === 'service unavailable' ? '无法连接本机后台' : error.message,
    );
    if (scenario === 'validate and trim') expect(receivedCode).toBe('mOck-7');
    if (scenario === 'rejected' || scenario === 'validate and trim') {
      await expect(input).toHaveValue('');
      await expect(input).toBeFocused();
      await expect(submit).toBeDisabled();
    } else {
      await expect(input).toHaveValue(
        scenario === 'edited while pending' ? 'mock-new' : 'mock-old',
      );
      await expect(submit).toBeEnabled();
    }
    expect(submissions).toBe(1);
  });
}

for (const status of ['logged_out', 'awaiting_code'] as const) {
  test(`portal form isolates drafts when the same bastion changes target (${status})`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      window.EventSource = class {
        onmessage?: (event: Event) => void;
        receive = (event: Event) => this.onmessage?.(event);
        constructor() {
          window.addEventListener('snapshot', this.receive);
          document.documentElement.dataset.streamReady = 'yes';
        }
        close() {
          window.removeEventListener('snapshot', this.receive);
        }
      } as unknown as typeof EventSource;
    });
    const state = portalSnapshot(status);
    const publish = () =>
      page.evaluate((snapshot) => {
        window.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(snapshot) }));
      }, state);
    const pending = Promise.withResolvers<void>();
    await page.route('**/api/rpc', async (route) => {
      await pending.promise;
      await route.fulfill({
        json: { ok: true, result: { url: 'https://portal.example.test', status: 'logged_in' } },
      });
    });
    await page.goto('/');
    await page.waitForFunction(() => document.documentElement.dataset.streamReady === 'yes');
    await publish();
    const login = status === 'logged_out';
    await page.getByRole('button', { name: login ? '门户未登录' : '门户待验证码' }).click();
    if (login) await page.getByLabel('门户用户名').fill('tester');
    const input = page.getByLabel(login ? '门户密码' : '短信验证码');
    const submit = page.getByRole('button', { name: login ? '登录门户' : '提交验证码' });
    const draft = login ? 'synthetic' : '000000';
    await input.fill(draft);
    state.config.bastions[0].name = 'Renamed';
    state.configRevision = 'b'.repeat(64);
    await publish();
    await expect(page.getByRole('dialog')).toContainText('Renamed');
    await expect(input).toHaveValue(draft);
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(submit).toBeDisabled();
    state.config.bastions[0].host = 'other.example.test';
    state.portal.demo.url = 'https://other.example.test';
    state.configRevision = 'c'.repeat(64);
    await publish();
    await expect(page.getByRole('dialog')).toContainText('other.example.test');
    await expect(input).toHaveValue('');
    await expect(submit).toBeDisabled();
    // Restoring the old destination must not revive its pending request.
    state.config.bastions[0].host = 'portal.example.test';
    state.portal.demo.url = 'https://portal.example.test';
    state.configRevision = 'b'.repeat(64);
    await publish();
    await expect(page.getByRole('dialog')).toContainText('portal.example.test');
    if (login) await page.getByLabel('门户用户名').fill('newtest');
    const revised = login ? 'replacement' : '111111';
    await input.fill(revised);
    pending.resolve();
    await expect(submit).toBeEnabled();
    await expect(input).toHaveValue(revised);
    await expect(page.getByText('门户已登录。', { exact: true })).toHaveCount(0);
    // A replacement can also arrive while typing, with no pending request.
    const dialog = page.getByRole('dialog');
    for (const change of ['account', 'target']) {
      await input.fill(revised);
      await expect(input).toBeFocused();
      if (change === 'account') state.portal.demo.username = 'another';
      else state.config.bastions[0].host = 'replacement.example.test';
      await publish();
      await expect(input).toHaveValue('');
      await expect(dialog.locator(':focus')).toHaveCount(1);
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: login ? '门户未登录' : '门户待验证码' }),
    ).toBeFocused();
  });
}

test('an incomplete login reply does not confirm login or dismiss the form', async ({ page }) => {
  await mockPortal(page, 'logged_out', true);
  await page.route('**/api/rpc', (route) =>
    route.fulfill({ json: { ok: true, result: { status: 'logged_in' } } }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: '门户未登录' }).click();
  const username = page.getByLabel('门户用户名');
  await username.fill('fixture');
  await page.getByRole('button', { name: '登录门户' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('无法确认门户状态');
  await expect(username).toHaveValue('fixture');
  await expect(page.getByRole('button', { name: '登录门户' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '门户未登录' })).toBeFocused();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

for (const success of [true, false]) {
  test(`a reopened form ignores the previous portal request (success=${success})`, async ({
    page,
  }) => {
    await mockPortal(page, 'logged_out', true);
    const pending = Promise.withResolvers<void>();
    await page.route('**/api/rpc', async (route) => {
      await pending.promise;
      await route.fulfill({
        status: success ? 200 : 400,
        json: success
          ? { ok: true, result: { status: 'logged_in', url: 'https://portal.example.test' } }
          : { ok: false, error: { code: 'BUSY', message: '旧请求失败' } },
      });
    });
    await page.goto('/');
    const open = page.getByRole('button', { name: '门户未登录' });
    const username = page.getByLabel('门户用户名');
    const login = page.getByRole('button', { name: '登录门户' });
    try {
      await open.click();
      await username.fill('first');
      await login.click();
      await expect(login).toBeDisabled();
      await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
      await open.click();
      await username.fill('replacement');
    } finally {
      pending.resolve();
    }
    await expect(login).toBeEnabled();
    await expect(username).toHaveValue('replacement');
    await expect(page.getByRole('alert')).toHaveCount(0);
  });
}
