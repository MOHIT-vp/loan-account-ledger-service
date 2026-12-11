import type { OpenAPIObject } from '@nestjs/swagger';

/**
 * Documentation-only additions to the generated OpenAPI document: one-line summaries and the error responses
 * every protected route shares (401/403/400/404 with the uniform error body). Behaviour is unchanged; the
 * 404 list below names only the operations that were checked to return 404 for an unknown id.
 */
const SUMMARIES: Record<string, string> = {
  'GET /api/v1/health': 'Liveness and database connectivity',
  'POST /api/v1/auth/login': 'Sign in and receive a JWT (rate limited)',
  'GET /api/v1/auth/me': 'The signed-in user',
  'POST /api/v1/borrowers': 'Create a borrower',
  'GET /api/v1/borrowers': 'List or search borrowers',
  'GET /api/v1/borrowers/{id}': 'One borrower',
  'GET /api/v1/loan-products': 'List loan products',
  'GET /api/v1/loan-products/{idOrCode}': 'One loan product by id or code',
  'POST /api/v1/loans': 'Create a loan (terms copied from the product)',
  'GET /api/v1/loans': 'List or search loans',
  'GET /api/v1/loans/{id}': 'One loan',
  'POST /api/v1/loans/{id}/disburse': 'Disburse a loan and persist its schedule',
  'GET /api/v1/loans/{id}/schedule': 'Repayment schedule with paid and outstanding amounts',
  'GET /api/v1/loans/{id}/balance': 'Balance derived from ledger entries, with payoff amount',
  'POST /api/v1/loans/{loanId}/repayments': 'Post a repayment (idempotent)',
  'GET /api/v1/loans/{loanId}/repayments': "A loan's repayments with allocations",
  'GET /api/v1/loans/{loanId}/accruals': "A loan's overdue-interest and penalty accruals",
  'GET /api/v1/repayments': 'Search repayments across loans',
  'GET /api/v1/repayments/{id}': 'One repayment',
  'POST /api/v1/repayments/{id}/reversal': 'Reverse a repayment (mirror journal, may reopen the loan)',
  'GET /api/v1/ledger/accounts': 'Chart of accounts',
  'GET /api/v1/ledger/transactions': 'Journal transactions with entries',
  'GET /api/v1/ledger/transactions/{id}': 'One journal transaction',
  'GET /api/v1/ledger/entries': 'Ledger entries',
  'GET /api/v1/ledger/trial-balance': 'Trial balance',
  'GET /api/v1/ledger/reconciliation': 'Global and per-loan reconciliation checks',
  'POST /api/v1/accruals/run': 'Run the interest and penalty accrual job now',
  'GET /api/v1/accruals/runs': 'Accrual job run history',
  'GET /api/v1/reports/portfolio-summary': 'Portfolio totals computed from the ledger',
  'GET /api/v1/reports/overdue-installments': 'Unpaid past-due instalments with days past due',
  'GET /api/v1/audit-logs': 'Audit trail, including refused requests',
};

const NOT_FOUND: Record<string, string> = {
  'GET /api/v1/borrowers/{id}': 'BORROWER_NOT_FOUND',
  'GET /api/v1/loan-products/{idOrCode}': 'LOANPRODUCT_NOT_FOUND',
  'GET /api/v1/loans/{id}': 'LOAN_NOT_FOUND',
  'POST /api/v1/loans/{id}/disburse': 'LOAN_NOT_FOUND',
  'GET /api/v1/loans/{id}/schedule': 'LOAN_NOT_FOUND',
  'GET /api/v1/loans/{id}/balance': 'LOAN_NOT_FOUND',
  'POST /api/v1/loans/{loanId}/repayments': 'LOAN_NOT_FOUND',
  'GET /api/v1/repayments/{id}': 'REPAYMENT_NOT_FOUND',
  'POST /api/v1/repayments/{id}/reversal': 'REPAYMENT_NOT_FOUND',
  'GET /api/v1/ledger/transactions/{id}': 'LEDGERTRANSACTION_NOT_FOUND',
};

const ERROR_REF = { $ref: '#/components/schemas/ErrorResponse' };
const errorContent = { 'application/json': { schema: ERROR_REF } };

export function addDocumentation(doc: OpenAPIObject): OpenAPIObject {
  doc.components = doc.components ?? {};
  doc.components.schemas = {
    ...(doc.components.schemas ?? {}),
    ErrorResponse: {
      type: 'object',
      required: ['statusCode', 'code', 'message', 'requestId', 'path', 'timestamp'],
      properties: {
        statusCode: { type: 'integer', example: 422 },
        code: { type: 'string', example: 'OVERPAYMENT' },
        message: { type: 'string' },
        details: { type: 'object', additionalProperties: true, description: 'Present for validation errors and some business rules' },
        requestId: { type: 'string', description: 'Echoes X-Request-Id; also in the audit trail and server logs' },
        path: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
      },
    },
  };
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of ['get', 'post'] as const) {
      const op = item[method];
      if (!op) continue;
      const key = `${method.toUpperCase()} ${path}`;
      if (SUMMARIES[key]) op.summary = SUMMARIES[key];
      const responses = op.responses as Record<string, { description: string; content?: unknown }>;
      // every documented error uses the uniform body
      for (const [code, r] of Object.entries(responses)) if (/^[45]/.test(code) && !r.content) r.content = errorContent;
      const add = (code: string, description: string) => {
        if (!responses[code]) responses[code] = { description, content: errorContent };
      };
      const hasInput = !!op.requestBody || (op.parameters ?? []).some((p) => 'in' in p && (p.in === 'query' || p.in === 'path'));
      if (hasInput) add('400', 'VALIDATION_FAILED (body or query) or BAD_REQUEST (malformed id)');
      if (op.security) {
        add('401', 'UNAUTHORIZED: missing, invalid or expired token (audited)');
        add('403', 'FORBIDDEN: role not permitted for this route (audited)');
      }
      if (NOT_FOUND[key]) add('404', NOT_FOUND[key]);
    }
  }
  return doc;
}
