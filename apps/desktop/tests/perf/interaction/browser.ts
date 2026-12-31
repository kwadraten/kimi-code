import { until, TIMEOUTS } from '@moonshot-ai/testkit/fixtures';
import { chromium, type Locator, type Page } from '@playwright/test';
import { expect } from 'vitest';

import type { Session } from './fixture';

const offline = '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost';

export function input(page: Page) {
  return page.getByRole('combobox', { name: 'Message input' });
}

export async function waitForFeedback(locator: Locator, state: 'visible' | 'hidden' = 'visible') {
  await until(`${locator.toString()} to be ${state}`, () => state === 'visible' ? locator.isVisible() : locator.isHidden(),
    { timeoutMs: TIMEOUTS.server });
}

async function interact<T>(page: Page, run: (page: Page) => Promise<T>) {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.name));
  page.setDefaultTimeout(TIMEOUTS.server);
  const skip = page.getByRole('button', { name: 'Skip', exact: true });
  await waitForFeedback(skip);
  await skip.click();
  await waitForFeedback(skip, 'hidden');
  await waitForFeedback(input(page));
  await page.bringToFront();
  await page.waitForFunction(() => document.visibilityState === 'visible' && document.hasFocus());
  const result = await run(page);
  expect(errors).toEqual([]);
  return result;
}

export async function withRenderer<T>(session: Session, run: (page: Page) => Promise<T>): Promise<T> {
  const { server } = session;
  const browser = await chromium.launch({ args: [offline, '--proxy-server=direct://'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1180 }, locale: 'en-US' });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      return url.origin === server.origin || ['blob:', 'data:'].includes(url.protocol) ? route.continue() : route.abort();
    });
    await page.goto(`${server.origin}/#token=${server.token}`);
    return await interact(page, run);
  } finally {
    await browser.close();
  }
}

export async function switchTo(page: Page, id: string, message: string, expectedDraft?: string) {
  const row = page.locator(`[data-session-id="${id}"] .t`);
  await row.waitFor();
  const start = performance.now();
  await row.click();
  await page.waitForURL(url => url.pathname.includes(id) || url.hash.includes(id));
  await waitForFeedback(page.getByText(message, { exact: false }).last());
  if (expectedDraft !== undefined) {
    await page.waitForFunction(text => {
      const editor = document.querySelector<HTMLElement>('[role="combobox"][aria-label="Message input"]');
      return editor !== null && editor.getClientRects().length > 0 && editor.innerText.trim() === text;
    }, expectedDraft);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    expect((await input(page).innerText()).trim()).toBe(expectedDraft);
  }
  return performance.now() - start;
}
