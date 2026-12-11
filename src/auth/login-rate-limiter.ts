import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

interface Window {
  count: number;
  resetAt: number;
}

export interface RateDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

/**
 * Fixed-window login limiter (in-memory, per process). Two independent budgets per window:
 *  - per client IP + e-mail: slows down password guessing against one account;
 *  - per client IP: slows down spraying many accounts from one address.
 * A successful login clears the IP + e-mail budget. With several API replicas, each keeps its
 * own counters, so the effective limit is multiplied by the replica count (documented limitation).
 */
@Injectable()
export class LoginRateLimiter {
  private readonly windows = new Map<string, Window>();
  private readonly maxPerAccount: number;
  private readonly maxPerIp: number;
  private readonly windowMs: number;

  constructor(config: ConfigService) {
    this.maxPerAccount = positiveInt(config.get('LOGIN_RATE_LIMIT_MAX'), 10);
    this.maxPerIp = positiveInt(config.get('LOGIN_RATE_LIMIT_IP_MAX'), 50);
    this.windowMs = positiveInt(config.get('LOGIN_RATE_LIMIT_WINDOW_SECONDS'), 60) * 1000;
  }

  /** Counts one attempt and says whether it may proceed. */
  hit(ip: string, email: string, now = Date.now()): RateDecision {
    this.sweep(now);
    const a = this.bump(`acct:${ip}:${email.toLowerCase()}`, now);
    const b = this.bump(`ip:${ip}`, now);
    if (a.count > this.maxPerAccount || b.count > this.maxPerIp) {
      const resetAt = Math.max(a.count > this.maxPerAccount ? a.resetAt : 0, b.count > this.maxPerIp ? b.resetAt : 0);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)) };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  succeeded(ip: string, email: string): void {
    this.windows.delete(`acct:${ip}:${email.toLowerCase()}`);
  }

  private bump(key: string, now: number): Window {
    let w = this.windows.get(key);
    if (!w || w.resetAt <= now) {
      w = { count: 0, resetAt: now + this.windowMs };
      this.windows.set(key, w);
    }
    w.count += 1;
    return w;
  }

  private sweep(now: number): void {
    if (this.windows.size < 10_000) return;
    for (const [k, w] of this.windows) if (w.resetAt <= now) this.windows.delete(k);
  }
}

function positiveInt(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
