import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { toJsonSafe } from '../common/json';
import { currentContext } from '../common/request-context';
import type { Tx } from '../common/tx';
import { PrismaService } from '../prisma/prisma.service';

export interface AuditActor {
  id: string | null;
  role: string;
}

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  /** Defaults to the authenticated user of the current request. */
  actor?: AuditActor;
}

const SENSITIVE_KEYS = /password|token|secret|authorization/i;

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEYS.test(k) ? '[REDACTED]' : redact(v);
    }
    return out;
  }
  return value;
}

/**
 * Append-only audit trail. `record` writes inside the caller's transaction so the audit row
 * commits (or rolls back) atomically with the change it describes.
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  private data(entry: AuditEntry): Prisma.AuditLogUncheckedCreateInput {
    const ctx = currentContext();
    const actor = entry.actor ?? (ctx?.user ? { id: ctx.user.id, role: ctx.user.role } : { id: null, role: 'SYSTEM' });
    const json = (v: unknown) => (v === undefined ? Prisma.JsonNull : (redact(toJsonSafe(v)) as Prisma.InputJsonValue));
    return {
      actorId: actor.id,
      actorRole: actor.role,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      before: json(entry.before),
      after: json(entry.after),
      requestId: ctx?.requestId ?? null,
    };
  }

  async record(tx: Tx, entry: AuditEntry): Promise<void> {
    await tx.auditLog.create({ data: this.data(entry) });
  }

  async recordStandalone(entry: AuditEntry): Promise<void> {
    await this.prisma.auditLog.create({ data: this.data(entry) });
  }
}
