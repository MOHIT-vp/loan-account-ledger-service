import { expect, type Page } from '@playwright/test';

export const USERS = {
  officer: { email: 'officer@example.test', password: process.env.SEED_LOAN_OFFICER_PASSWORD ?? '' },
  manager: { email: 'manager@example.test', password: process.env.SEED_MANAGER_PASSWORD ?? '' },
  auditor: { email: 'auditor@example.test', password: process.env.SEED_AUDITOR_PASSWORD ?? '' },
};

export async function signIn(page: Page, who: keyof typeof USERS) {
  const u = USERS[who];
  if (!u.password) throw new Error(`Missing seed password for ${who}; run via scripts/run-browser-tests.sh`);
  await page.goto('/login');
  await page.getByLabel('E-mail').fill(u.email);
  await page.getByLabel('Password').fill(u.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByTestId('current-user')).toHaveText(u.email);
}

export async function signOut(page: Page) {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
}

export const uniq = () => Math.random().toString(36).slice(2, 8);

export const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
