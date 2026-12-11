import { expect, test, type Page } from '@playwright/test';
import { nav, signIn, signOut } from './helpers';

/** Captures README screenshots from a populated database (see scripts/capture-screenshots.sh). */
const DIR = process.env.SCREENSHOT_DIR ?? 'screenshots';
const shot = async (page: Page, name: string) => {
  await page.waitForLoadState('networkidle');
  await expect(page.getByText('Loading', { exact: false })).toHaveCount(0, { timeout: 15_000 });
  await page.screenshot({ path: `${DIR}/${name}.png`, fullPage: false });
};

test.describe.configure({ mode: 'serial' });

test('desktop screenshots', async ({ page, isMobile }) => {
  test.skip(isMobile, 'desktop only');
  await page.goto('/login');
  await shot(page, '01-sign-in');
  await signIn(page, 'manager');
  await shot(page, '02-overview-manager');

  await nav(page).getByRole('link', { name: 'Loans' }).click();
  await page.getByLabel('Status').selectOption('ACTIVE');
  await expect(page.locator('table tbody tr').first()).toBeVisible();
  await shot(page, '03-loans');

  // a loan that has a reversed repayment
  const rev = await page.evaluate(async () => (await (await fetch('/api/backend/repayments?reversed=true&page=1&pageSize=1')).json()).data[0]);
  await page.goto(`/loans/${rev.loanId}`);
  await expect(page.getByTestId('payoff')).toBeVisible();
  await shot(page, '04-loan-schedule');
  await page.getByRole('tab', { name: 'Repayments' }).click();
  await expect(page.getByText('Reversed', { exact: true }).first()).toBeVisible();
  await shot(page, '05-loan-repayments-with-reversal');
  await page.getByRole('tab', { name: 'Journal' }).click();
  await expect(page.getByTestId('t-account').first()).toBeVisible();
  await shot(page, '06-loan-journal-t-accounts');

  await nav(page).getByRole('link', { name: 'Journal' }).click();
  await page.getByLabel('Journal type').selectOption('REVERSAL');
  await expect(page.getByTestId('t-account').first()).toBeVisible();
  await shot(page, '07-journal-explorer-reversals');
  await nav(page).getByRole('link', { name: 'Trial balance' }).click();
  await expect(page.getByTestId('recon-status')).toBeVisible();
  await shot(page, '08-trial-balance-reconciliation');
  await nav(page).getByRole('link', { name: 'Overdue' }).click();
  await expect(page.getByRole('heading', { name: 'Overdue instalments' })).toBeVisible();
  await expect(page.locator('table tbody tr').first()).toBeVisible();
  await shot(page, '09-overdue-instalments');
  await nav(page).getByRole('link', { name: 'Repayments' }).click();
  await expect(page.getByRole('heading', { name: 'Repayments' })).toBeVisible();
  await expect(page.locator('table tbody tr').first()).toBeVisible();
  await shot(page, '10-repayments');

  await page.goto(`/loans/${rev.loanId}`);
  await page.getByRole('button', { name: 'Post repayment' }).click();
  await page.getByLabel('Amount (₹)').fill('1,00,00,00,000');
  await page.getByRole('dialog').getByRole('button', { name: 'Post repayment' }).click();
  await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toBeVisible();
  await shot(page, '11-overpayment-refused');
  await page.keyboard.press('Escape');
  await signOut(page);

  await signIn(page, 'auditor');
  await nav(page).getByRole('link', { name: 'Audit trail' }).click();
  await page.getByLabel('Action').selectOption('AUTHORIZATION_DENIED');
  await page.getByRole('button', { name: 'Details' }).first().click();
  await shot(page, '12-audit-denied-access');
});

test('mobile screenshot @mobile', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'mobile only');
  await signIn(page, 'officer');
  await shot(page, '13-mobile-overview');
  // no horizontal page overflow on a phone-sized screen
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const loan = await page.evaluate(async () => (await (await fetch('/api/backend/loans?status=ACTIVE&page=1&pageSize=1')).json()).data[0]);
  await page.goto(`/loans/${loan.id}`);
  await expect(page.getByTestId('payoff')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shot(page, '14-mobile-loan');
});
