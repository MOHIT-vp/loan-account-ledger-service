import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service';
import { AuthUser, currentContext } from '../common/request-context';
import { PrismaService } from '../prisma/prisma.service';
import { IS_PUBLIC_KEY, Role, ROLES_KEY } from './roles.decorator';

interface JwtPayload {
  sub: string;
  role: Role;
  email: string;
}

/**
 * Global guard: (1) authenticates the Bearer JWT and re-checks the user is still active with
 * the same role in the database, (2) enforces @Roles server-side. Default deny.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) return true;

    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const header = req.header('authorization') ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) return this.deny(req, 401, 'MISSING_TOKEN', 'Missing bearer token');

    let payload: JwtPayload;
    try {
      payload = await this.jwt.verifyAsync<JwtPayload>(token);
    } catch {
      return this.deny(req, 401, 'INVALID_TOKEN', 'Invalid or expired token');
    }
    const user = await this.prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || !user.active || user.role !== payload.role) return this.deny(req, 401, 'USER_INACTIVE', 'User is not active');

    const authUser: AuthUser = { id: user.id, email: user.email, role: user.role };
    req.user = authUser;
    const ctx = currentContext();
    if (ctx) ctx.user = authUser;

    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, targets);
    if (!roles || !roles.includes(authUser.role)) {
      return this.deny(req, 403, 'ROLE_NOT_PERMITTED', `Role ${authUser.role} is not permitted to perform this action`, authUser);
    }
    return true;
  }

  /**
   * Every denied request leaves an append-only audit row (who, what route, why) before the error
   * is returned. The bearer token itself is never recorded. Audit failures never turn a denial
   * into an allow.
   */
  private async deny(req: Request, status: 401 | 403, reason: string, message: string, user?: AuthUser): Promise<never> {
    const route = `${req.method} ${(req.originalUrl ?? req.url).split('?')[0]}`.slice(0, 100);
    try {
      await this.audit.recordStandalone({
        action: status === 401 ? 'AUTHENTICATION_DENIED' : 'AUTHORIZATION_DENIED',
        entityType: 'Route',
        entityId: route,
        after: { status, reason, ip: req.ip ?? null, ...(user ? { email: user.email } : {}) },
        actor: user ? { id: user.id, role: user.role } : { id: null, role: 'ANONYMOUS' },
      });
    } catch {
      /* the denial stands even if the audit write fails */
    }
    throw status === 401 ? new UnauthorizedException(message) : new ForbiddenException(message);
  }
}
