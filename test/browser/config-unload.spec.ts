import { expect, test } from '@playwright/test';

test('reload protects a rejected configuration draft until reset or successful save', async ({
  page,
}) => {
  const state = {
    config: {
      bastions: [{ id: 'fixture', name: 'Fixture', host: '192.0.2.1' }],
      assets: [],
      leaseSeconds: 300,
      maxSshConnections: 4,
      port: 8766,
    },
    configRevision: '0'.repeat(64),
    sessions: [],
    operations: [],
    batches: [],
    portal: {},
    portalCredentials: {},
  };
  await page.routeWebSocket(/.*/, () => {});
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  let saves = 0;
  await page.route('**/api/rpc', (route) => {
    saves++;
    if (saves === 1)
      return route.fulfill({
        status: 400,
        json: { ok: false, error: { code: 'INVALID_CONFIG', message: '保存未成功' } },
      });
    state.config = route.request().postDataJSON().args.config;
    state.configRevision = '1'.repeat(64);
    return route.fulfill({ json: { ok: true, result: state.config } });
  });
  await page.route('**/api/state', (route) => route.fulfill({ json: state }));
  await page.goto('/');
  const open = page.getByRole('button', { name: '系统配置' });
  const seconds = page.getByLabel('占用时长（秒）');
  const save = page.getByRole('button', { name: '保存配置' });
  await open.click();
  await expect(seconds).toHaveAccessibleDescription('占用时长：5 分钟');
  await seconds.fill('3661');
  await expect(seconds).toHaveAccessibleDescription('占用时长：1 小时 1 分钟 1 秒');
  await seconds.fill('10.5');
  await expect(seconds).toHaveAccessibleDescription('请输入 10 至 86400 之间的整数秒。');
  await expect(seconds).toHaveAttribute('aria-invalid', 'true');
  await seconds.fill('350');
  await expect(seconds).toHaveAccessibleDescription('占用时长：5 分钟 50 秒');
  await expect(seconds).not.toHaveAttribute('aria-invalid');
  expect(saves).toBe(0);
  // Repeated submits in one turn must share the workspace's in-flight guard.
  await save.evaluate((button: HTMLButtonElement) => {
    button.form!.requestSubmit();
    button.form!.requestSubmit();
  });
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('保存未成功');
  expect(saves).toBe(1);
  // A cancelled reload never commits a navigation. Wait for its prompt instead.
  const prompt = page.waitForEvent('dialog');
  await page.evaluate(() => {
    window.setTimeout(() => window.location.reload(), 0);
  });
  const dialog = await prompt;
  await dialog.dismiss();
  expect(dialog.type()).toBe('beforeunload');
  const dialogs: string[] = [];
  page.on('dialog', async (unexpected) => {
    dialogs.push(unexpected.type());
    await unexpected.accept();
  });
  await expect(seconds).toHaveValue('350');
  expect(saves).toBe(1);

  await page.getByRole('button', { name: '还原表单' }).click();
  await expect(seconds).toHaveValue('300');
  await expect(seconds).toHaveAccessibleDescription('占用时长：5 分钟');
  await page.reload();
  await open.click();
  await seconds.fill('380');
  await save.click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.reload();
  await open.click();
  await expect(seconds).toHaveValue('380');
  expect(dialogs).toEqual([]);
  expect(saves).toBe(2);
});
