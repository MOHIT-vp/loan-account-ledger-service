import next from 'eslint-config-next';

const config = [
  ...next,
  { ignores: ['.next/**', 'node_modules/**', 'playwright-report/**', 'test-results/**', 'next-env.d.ts'] },
  {
    rules: {
      // Money is integer paise strings from the API; never parse it as a float in the browser.
      'no-restricted-globals': ['error', { name: 'parseFloat', message: 'Money is handled as integer paise strings.' }],
    },
  },
];
export default config;
