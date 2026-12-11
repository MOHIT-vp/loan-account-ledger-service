import { NextRequest, NextResponse } from 'next/server';
import { API_BASE_URL, cookieOptions, SESSION_COOKIE } from '@/lib/server/session';
import { CSRF_HEADER, mutationAllowed, selfHost } from '@/lib/server/proxy';

export const dynamic = 'force-dynamic';

function clientIp(req: NextRequest): string | null {
  return req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null;
}

/** Sign in: the API's JWT is stored only in an httpOnly cookie; the browser receives the profile. */
export async function POST(req: NextRequest) {
  if (!mutationAllowed('POST', req.headers, selfHost(req.headers))) {
    return NextResponse.json({ code: 'CSRF_REJECTED', message: 'Request rejected' }, { status: 403 });
  }
  let body: { email?: unknown; password?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ code: 'VALIDATION_FAILED', message: 'Enter your e-mail and password' }, { status: 400 });
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const ip = clientIp(req);
  if (ip) headers['x-forwarded-for'] = ip;
  const upstream = await fetch(`${API_BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email: body.email, password: body.password }),
    cache: 'no-store',
  }).catch(() => null);
  if (!upstream) return NextResponse.json({ code: 'API_UNREACHABLE', message: 'The ledger service is not reachable' }, { status: 502 });
  const data = await upstream.json().catch(() => ({}));
  if (!upstream.ok) {
    const res = NextResponse.json({ code: data.code ?? 'LOGIN_FAILED', message: data.message ?? 'Sign-in failed' }, { status: upstream.status });
    const retry = upstream.headers.get('retry-after');
    if (retry) res.headers.set('retry-after', retry);
    return res;
  }
  const res = NextResponse.json({ user: data.user, expiresInSeconds: data.expiresInSeconds });
  res.cookies.set(SESSION_COOKIE, data.accessToken, cookieOptions(Number(data.expiresInSeconds) || 3600));
  return res;
}

/** Current user, verified by the API on every call (role or deactivation changes apply immediately). */
export async function GET(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.json({ code: 'UNAUTHORIZED', message: 'Not signed in' }, { status: 401 });
  const upstream = await fetch(`${API_BASE_URL}/api/v1/auth/me`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' }).catch(() => null);
  if (!upstream) return NextResponse.json({ code: 'API_UNREACHABLE', message: 'The ledger service is not reachable' }, { status: 502 });
  if (!upstream.ok) {
    const res = NextResponse.json({ code: 'UNAUTHORIZED', message: 'Session expired' }, { status: 401 });
    res.cookies.set(SESSION_COOKIE, '', cookieOptions(0));
    return res;
  }
  return NextResponse.json({ user: await upstream.json() });
}

/** Sign out: the cookie is cleared (JWTs are short-lived; the API has no server-side session to revoke). */
export async function DELETE(req: NextRequest) {
  if (req.headers.get(CSRF_HEADER) !== '1') return NextResponse.json({ code: 'CSRF_REJECTED' }, { status: 403 });
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, '', cookieOptions(0));
  return res;
}
