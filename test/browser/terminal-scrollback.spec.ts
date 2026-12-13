import { test, expect } from '@playwright/test';

test('return to latest output from scrollback without reconnecting or sending input', async ({
  page,
  request,
}) => {
  const state = await (await request.get('/api/state')).json();
  state.sessions = [
    { asset: 'demo', ip: state.config.assets[0].ip, status: 'ready', connected: true },
  ];
  await page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
  let connections = 0;
  let sendOutput!: (text: string) => void;
  const inputs: string[] = [];
  await page.routeWebSocket('**/terminal/demo', (socket) => {
    connections++;
    sendOutput = (text) => socket.send(JSON.stringify({ type: 'output', text }));
    socket.onMessage((frame) => {
      const message = JSON.parse(String(frame));
      if (message.type === 'input') inputs.push(message.text);
    });
    const text = 'history row\n'.repeat(200) + 'latest row';
    socket.send(JSON.stringify({ type: 'snapshot', text }));
  });
  await page.goto('/?asset=demo');
  const terminal = page.getByTestId('terminal');
  const latest = page.getByRole('button', { name: /回到最新输出/ });
  await expect(terminal).toContainText('latest row');
  await expect(latest).toBeHidden();
  await terminal.locator('.xterm-screen').hover();
  await page.mouse.wheel(0, -1200);
  await expect(terminal).not.toContainText('latest row');
  await expect(latest).toBeVisible();
  await expect(latest).not.toContainText('有新输出');
  sendOutput('\r\nfresh row');
  await expect(latest).toContainText('有新输出');
  await expect(terminal).not.toContainText('fresh row');
  await latest.click();
  await expect(terminal).toContainText('latest row');
  await expect(latest).toBeHidden();
  await expect(terminal.locator('textarea')).toBeFocused();
  await expect(terminal).toContainText('fresh row');
  const cursor = terminal.locator('.xterm-cursor');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(cursor).not.toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(cursor).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(cursor).not.toHaveCSS('animation-name', 'none');
  await terminal.locator('.xterm-screen').hover();
  await page.mouse.wheel(0, -1200);
  await expect(latest).toBeVisible();
  await expect(latest).not.toContainText('有新输出');
  expect(connections).toBe(1);
  expect(inputs).toEqual([]);
});
