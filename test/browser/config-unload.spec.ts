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
  const dialogs: string[] = [];
  page.on('dialog', async (dialog) => {
    dialogs.push(dialog.type());
    await dialog.dismiss();
  });
  await page.goto('/');
  const open = page.getByRole('button', { name: '系统配置' });
  const seconds = page.getByLabel('占用时长（秒）');
  const save = page.getByRole('button', { name: '保存配置' });
  await open.click();
  await seconds.fill('350');
  await save.click();
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  await page.reload().catch((error) => {
    if (!String(error).includes('ERR_ABORTED')) throw error;
  });
  expect(dialogs).toEqual(['beforeunload']);
  await expect(seconds).toHaveValue('350');
  expect(saves).toBe(1);

  await page.getByRole('button', { name: '还原表单' }).click();
  await expect(seconds).toHaveValue('300');
  await page.reload();
  await open.click();
  await seconds.fill('380');
  await save.click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.reload();
  await open.click();
  await expect(seconds).toHaveValue('380');
  expect(dialogs).toEqual(['beforeunload']);
  expect(saves).toBe(2);
});
