/** Combined unit + integration run with code coverage over src/ (real PostgreSQL for the e2e project). */
const unit = require('./jest.unit.config');
const e2e = require('./jest.e2e.config');

module.exports = {
  projects: [{ ...unit, displayName: 'unit' }, { ...e2e, displayName: 'e2e' }],
  collectCoverageFrom: ['src/**/*.ts', '!src/main.ts', '!src/**/*.module.ts', '!src/**/*.dto.ts'],
  coverageDirectory: 'reports/coverage',
  coverageReporters: ['text-summary', 'json-summary', 'lcov'],
};
