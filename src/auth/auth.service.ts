import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';

// Pre-computed hash so unknown e-mails take the same time as wrong passwords.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-password', 10);

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
  ) {}

  async login(email: string, password: string) {
    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !ok || !user.active) {
      await this.audit.recordStandalone({
        action: 'LOGIN_FAILED',
        entityType: 'User',
        entityId: user?.id ?? 'unknown',
        after: { email: email.toLowerCase() },
        actor: { id: user?.id ?? null, role: user?.role ?? 'ANONYMOUS' },
      });
      throw new UnauthorizedException('Invalid credentials');
    }
    const expiresIn = Number(this.config.get('JWT_EXPIRES_IN_SECONDS') ?? 3600);
    const accessToken = await this.jwt.signAsync({ sub: user.id, role: user.role, email: user.email }, { expiresIn });
    await this.audit.recordStandalone({
      action: 'LOGIN_SUCCEEDED',
      entityType: 'User',
      entityId: user.id,
      actor: { id: user.id, role: user.role },
    });
    return {
      accessToken,
      tokenType: 'Bearer',
      expiresInSeconds: expiresIn,
      user: { id: user.id, email: user.email, fullName: user.fullName, role: user.role },
    };
  }
}
