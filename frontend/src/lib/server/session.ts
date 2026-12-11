import 'server-only';

export const SESSION_COOKIE = 'll_session';
export const API_BASE_URL = (process.env.API_BASE_URL ?? 'http://127.0.0.1:3100').replace(/\/+$/, '');

export function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: process.env.SESSION_COOKIE_SECURE === 'true',
    path: '/',
    maxAge: Math.max(0, Math.floor(maxAgeSeconds)),
  };
}
