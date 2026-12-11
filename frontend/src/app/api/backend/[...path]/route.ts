import { NextRequest, NextResponse } from 'next/server';
import { FORWARDED_RESPONSE_HEADERS, mutationAllowed, selfHost, upstreamHeaders, upstreamPath } from '@/lib/server/proxy';
import { API_BASE_URL, cookieOptions, SESSION_COOKIE } from '@/lib/server/session';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ path: string[] }> };

async function forward(req: NextRequest, ctx: Ctx) {
  const { path } = await ctx.params;
  const target = upstreamPath(path, req.nextUrl.search);
  if (!target) return NextResponse.json({ code: 'NOT_FOUND', message: 'Unknown API path' }, { status: 404 });
  if (!mutationAllowed(req.method, req.headers, selfHost(req.headers))) {
    return NextResponse.json({ code: 'CSRF_REJECTED', message: 'Request rejected' }, { status: 403 });
  }
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.json({ code: 'UNAUTHORIZED', message: 'Not signed in' }, { status: 401 });
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null;
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const upstream = await fetch(`${API_BASE_URL}${target}`, {
    method: req.method,
    headers: upstreamHeaders(req.headers, token, ip),
    body: hasBody ? await req.text() : undefined,
    cache: 'no-store',
    redirect: 'manual',
  }).catch(() => null);
  if (!upstream) return NextResponse.json({ code: 'API_UNREACHABLE', message: 'The ledger service is not reachable' }, { status: 502 });
  const res = new NextResponse(await upstream.arrayBuffer(), { status: upstream.status });
  for (const h of FORWARDED_RESPONSE_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) res.headers.set(h, v);
  }
  res.headers.set('cache-control', 'no-store');
  if (upstream.status === 401) res.cookies.set(SESSION_COOKIE, '', cookieOptions(0));
  return res;
}

export { forward as GET, forward as POST };
