import { expect, test } from '@playwright/test';

for (const scenario of ['rejected', 'edited while pending', 'service unavailable']) {
  test(`portal code: ${scenario}`, async ({ page }) => {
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
      portal: { demo: { status: 'awaiting_code', url: 'https://portal.example.test' } },
      portalCredentials: {},
    };
    await page.route('**/api/events', (route) =>
      route.fulfill({
        contentType: 'text/event-stream',
        body: 'data: ' + JSON.stringify(state) + '\n\n',
      }),
    );
    const pending = Promise.withResolvers<void>();
    const error = { code: 'PORTAL_CODE_FAILED', message: '请重新输入验证码' };
    let submissions = 0;
    await page.route('**/api/rpc', async (route) => {
      if (route.request().postDataJSON().action !== 'portal_code') return route.abort();
      submissions++;
      await pending.promise;
      if (scenario === 'service unavailable') return route.abort();
      await route.fulfill({ status: 400, json: { ok: false, error } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: '门户待验证码' }).click();
    const input = page.getByLabel('短信验证码');
    const submit = page.getByRole('button', { name: '提交验证码' });
    await input.fill('mock-old');
    await submit.click();
    await expect(submit).toBeDisabled();
    if (scenario === 'edited while pending') await input.fill('mock-new');
    pending.resolve();
    await expect(page.getByRole('alert')).toContainText(
      scenario === 'service unavailable' ? '无法连接本机后台' : error.message,
    );
    if (scenario === 'rejected') {
      await expect(input).toHaveValue('');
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
