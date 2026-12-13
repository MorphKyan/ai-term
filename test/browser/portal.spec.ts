import { expect, test, type Page } from '@playwright/test';

async function mockPortal(page: Page, status: 'logged_out' | 'awaiting_code', saved = false) {
  const state = {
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
    portal: { demo: { status, url: 'https://portal.example.test' } },
    portalCredentials: { demo: saved },
  };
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
      for (const invalid of ['  ', 'xy', 'mock code', 'mock!', 'x'.repeat(33)]) {
        await input.fill(invalid);
        await expect(input).toHaveAccessibleDescription(/3 至 32 位验证码/);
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
    await expect(page.getByRole('alert')).toContainText(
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
