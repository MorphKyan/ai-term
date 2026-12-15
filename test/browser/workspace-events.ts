import type { Page } from '@playwright/test';

export function routeWorkspaceEvents(page: Page, state: unknown) {
  return page.route('**/api/events', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(state) + '\n\n',
    }),
  );
}
