/**
 * Pure rules for the server-side API proxy (unit-tested). The browser never holds the JWT:
 * the proxy reads it from the httpOnly cookie and forwards only allow-listed headers.
 */
export const CSRF_HEADER = 'x-ledger-csrf';
const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const FORWARDED_REQUEST_HEADERS = ['content-type', 'idempotency-key', 'x-request-id', 'accept'];
export const FORWARDED_RESPONSE_HEADERS = ['content-type', 'x-request-id', 'idempotent-replayed', 'x-delivery-outcome', 'retry-after'];

/** Only plain path segments under /api/v1 can be reached; no traversal, no absolute URLs. */
export function upstreamPath(segments: string[], search: string): string | null {
  if (segments.length === 0 || segments.length > 8) return null;
  if (!segments.every((s) => SAFE_SEGMENT.test(s) && s !== '.' && s !== '..')) return null;
  return `/api/v1/${segments.join('/')}${search}`;
}

/**
 * Mutations must carry the custom header and, when the browser sends an Origin, it must be this
 * console's own host (a CSRF defence on top of SameSite=Strict). `selfHost` is the Host header
 * the browser used (or PUBLIC_ORIGIN's host when set behind a proxy).
 */
export function mutationAllowed(method: string, headers: Headers, selfHost: string | null): boolean {
  if (method === 'GET' || method === 'HEAD') return true;
  if (headers.get(CSRF_HEADER) !== '1') return false;
  const origin = headers.get('origin');
  if (origin === null) return true;
  try {
    return selfHost !== null && new URL(origin).host === selfHost;
  } catch {
    return false;
  }
}

export function selfHost(headers: Headers): string | null {
  const configured = process.env.PUBLIC_ORIGIN;
  if (configured) {
    try {
      return new URL(configured).host;
    } catch {
      return null;
    }
  }
  return headers.get('host');
}

export function upstreamHeaders(incoming: Headers, token: string | undefined, clientIp: string | null): Headers {
  const out = new Headers();
  for (const h of FORWARDED_REQUEST_HEADERS) {
    const v = incoming.get(h);
    if (v) out.set(h, v);
  }
  if (token) out.set('authorization', `Bearer ${token}`);
  if (clientIp) out.set('x-forwarded-for', clientIp);
  return out;
}
