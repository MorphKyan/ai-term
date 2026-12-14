import type { Page } from '@playwright/test';

export function selectedTab(page: Page) {
  return page.locator('.connection-list button[aria-pressed="true"] strong');
}
