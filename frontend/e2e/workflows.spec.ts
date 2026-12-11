import { expect, test } from '@playwright/test';
import { nav, signIn, signOut, uniq } from './helpers';

test.describe('Loan lifecycle in the browser (real API, real PostgreSQL)', () => {
  // Later tests read the data the lifecycle test creates in the fresh database.
  test.describe.configure({ mode: 'serial' });
  test('officer creates a borrower and a loan; manager disburses; officer repays; manager reverses; auditor sees the trail', async ({ page }) => {
    const name = `Playwright Borrower ${uniq()}`;

    // Officer: borrower + loan
    await signIn(page, 'officer');
    await nav(page).getByRole('link', { name: 'Borrowers' }).click();
    await page.getByRole('button', { name: 'Add borrower' }).click();
    await page.getByLabel('Full name').fill(name);
    await page.getByLabel('Mobile number').fill('+919812345678');
    await page.getByRole('dialog').getByRole('button', { name: 'Add borrower' }).click();
    await expect(page.getByRole('heading', { name })).toBeVisible();
    await page.getByRole('link', { name: 'New loan for this borrower' }).click();
    await page.getByText('Monthly Reducing-Balance EMI Loan').click();
    await expect(page.getByLabel('Borrower', { exact: true })).toHaveValue(/.+/);
    await page.getByLabel('Principal (₹)').fill('1,00,000');
    await page.getByLabel(/Instalments/).fill('12');
    await page.getByRole('button', { name: 'Create loan' }).click();
    await expect(page.getByText('Awaiting disbursement')).toBeVisible();
    await expect(page.getByText('Projected schedule if disbursed today')).toBeVisible();
    const loanUrl = page.url();
    // officers cannot disburse
    await expect(page.getByRole('button', { name: 'Disburse' })).toHaveCount(0);
    await signOut(page);

    // Manager: disburse
    await signIn(page, 'manager');
    await page.goto(loanUrl);
    await page.getByRole('button', { name: 'Disburse' }).click();
    await page.getByRole('button', { name: 'Disburse loan' }).click();
    await expect(page.getByText('Active', { exact: true })).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: '₹9,168.00' }).first()).toBeVisible(); // EMI of ₹1,00,000 @ 18% for 12 months
    await signOut(page);

    // Officer: repayment, with an overpayment refused first
    await signIn(page, 'officer');
    await page.goto(loanUrl);
    const payoff = await page.getByTestId('payoff').innerText();
    await page.getByRole('button', { name: 'Post repayment' }).click();
    await page.getByLabel('Amount (₹)').fill('99,99,999');
    await page.getByRole('button', { name: 'Post repayment' }).last().click();
    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toContainText('Overpayments are not accepted');
    await page.getByLabel('Amount (₹)').fill('2000');
    await page.getByRole('button', { name: 'Retry posting' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Posted ₹2,000.00' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('payoff')).not.toHaveText(payoff);
    await page.getByRole('tab', { name: 'Repayments' }).click();
    await expect(page.getByRole('cell', { name: '₹2,000.00' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reverse' })).toHaveCount(0); // officers cannot reverse
    await signOut(page);

    // Manager: reverse with a reason; payoff goes back to the original amount
    await signIn(page, 'manager');
    await page.goto(loanUrl);
    await page.getByRole('tab', { name: 'Repayments' }).click();
    await page.getByRole('button', { name: 'Reverse' }).click();
    await page.getByRole('button', { name: 'Reverse repayment' }).click();
    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toContainText('at least 10 characters');
    await page.getByLabel('Reason').fill('Payment bounced in browser test');
    await page.getByRole('button', { name: 'Reverse repayment' }).click();
    await expect(page.getByText('Reversed', { exact: true })).toBeVisible();
    await expect(page.getByTestId('payoff')).toHaveText(payoff);
    await page.getByRole('tab', { name: 'Journal' }).click();
    await expect(page.getByText('Reversal', { exact: true }).first()).toBeVisible();
    await expect(page.getByTestId('balance-state').first()).toHaveText('Balanced');
    await signOut(page);

    // Auditor: audit trail shows the reversal, the trial balance is reconciled
    await signIn(page, 'auditor');
    await nav(page).getByRole('link', { name: 'Audit trail' }).click();
    await page.getByLabel('Action').selectOption('REPAYMENT_REVERSED');
    await expect(page.getByRole('table').getByText('Repayment reversed').first()).toBeVisible();
    await page.getByRole('button', { name: 'Details' }).first().click();
    await expect(page.locator('pre').filter({ hasText: 'Payment bounced in browser test' })).toBeVisible();
    await nav(page).getByRole('link', { name: 'Trial balance' }).click();
    await expect(page.getByTestId('recon-status')).toContainText('Ledger reconciled');
    await expect(page.getByTestId('recon-status')).toContainText('₹0.00');
  });

  test('role-specific navigation and refused pages', async ({ page }) => {
    await signIn(page, 'officer');
    await expect(nav(page).getByRole('link', { name: 'Journal' })).toHaveCount(0);
    await expect(nav(page).getByRole('link', { name: 'Audit trail' })).toHaveCount(0);
    await page.goto('/audit');
    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toContainText('Your role cannot view this.');
    await signOut(page);
    await signIn(page, 'auditor');
    await expect(nav(page).getByRole('link', { name: 'Journal' })).toBeVisible();
    await expect(nav(page).getByRole('link', { name: 'New loan' })).toHaveCount(0);
    await nav(page).getByRole('link', { name: 'Journal' }).click();
    await expect(page.getByTestId('t-account').first()).toBeVisible();
    // opening the create form directly does not offer an action the API would refuse
    await page.goto('/loans/new');
    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toContainText('Your role cannot create loans.');
    await expect(page.getByRole('button', { name: 'Create loan' })).toHaveCount(0);
  });

  test('search, filters and pagination on lists', async ({ page }) => {
    await signIn(page, 'manager');
    await nav(page).getByRole('link', { name: 'Loans' }).click();
    await page.getByLabel('Status').selectOption('ACTIVE');
    await expect(page.getByRole('row').nth(1)).toContainText('Active');
    await page.getByLabel('Search loans').fill('zz-no-such-loan');
    await expect(page.getByText('No loans match these filters')).toBeVisible();
    await nav(page).getByRole('link', { name: 'Repayments' }).click();
    await page.getByLabel('Reversal state').selectOption('true');
    await expect(page.getByRole('cell', { name: /Reversed/ }).first()).toBeVisible();
    await nav(page).getByRole('link', { name: 'Overdue' }).click();
    await expect(page.getByRole('heading', { name: 'Overdue instalments' })).toBeVisible();
  });

  test('wrong password shows a clear error and no session is created', async ({ page, context }) => {
    await page.goto('/login');
    await page.getByLabel('E-mail').fill('auditor@example.test');
    await page.getByLabel('Password').fill('definitely-not-it');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toContainText('do not match an active user');
    expect((await context.cookies()).find((c) => c.name === 'll_session')).toBeUndefined();
  });

  test('the session token is an httpOnly cookie that page scripts cannot read @mobile', async ({ page, context }) => {
    await signIn(page, 'auditor');
    const cookie = (await context.cookies()).find((c) => c.name === 'll_session');
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe('Strict');
    expect(await page.evaluate(() => document.cookie)).not.toContain('ll_session');
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toMatch(/eyJ/);
    // a cross-site style POST without the CSRF header is refused by the proxy
    const status = await page.evaluate(async () => (await fetch('/api/backend/borrowers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status);
    expect(status).toBe(403);
  });

  test('responsive layout: navigation collapses behind a menu button on small screens @mobile', async ({ page, isMobile }) => {
    test.skip(!isMobile, 'mobile only');
    await signIn(page, 'officer');
    const menu = page.getByRole('button', { name: 'Open navigation' });
    await expect(menu).toBeVisible();
    await menu.click();
    await nav(page).getByRole('link', { name: 'Loans' }).click();
    await expect(page.getByRole('heading', { name: 'Loans' })).toBeVisible();
    for (const path of ['/', '/loans', '/repayments', '/borrowers']) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no horizontal overflow on ${path}`).toBe(true);
    }
  });
});
