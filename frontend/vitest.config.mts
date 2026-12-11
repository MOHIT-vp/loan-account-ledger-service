import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/app/**/page.tsx', 'src/app/**/layout.tsx', 'src/app/**/route.ts', 'src/app/**/login-form.tsx', 'src/app/not-found.tsx'],
      reporter: ['text-summary', 'json-summary'],
      reportsDirectory: '../reports/coverage-frontend',
    },
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
  },
});
