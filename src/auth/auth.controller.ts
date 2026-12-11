import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags, ApiTooManyRequestsResponse, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import type { AuthUser } from '../common/request-context';
import { LoginDto } from './auth.dto';
import { AuthService } from './auth.service';
import { CurrentUser } from './current-user.decorator';
import { LoginRateLimiter } from './login-rate-limiter';
import { Public, Roles } from './roles.decorator';

@ApiTags('auth')
@Controller({ path: 'auth', version: '1' })
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly limiter: LoginRateLimiter,
    private readonly audit: AuditService,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  @ApiOkResponse({ description: 'JWT access token and user profile' })
  @ApiUnauthorizedResponse({ description: 'Invalid credentials' })
  @ApiTooManyRequestsResponse({ description: 'LOGIN_RATE_LIMITED: too many attempts; see the Retry-After header' })
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const ip = req.ip ?? 'unknown';
    const decision = this.limiter.hit(ip, dto.email);
    if (!decision.allowed) {
      res.setHeader('Retry-After', String(decision.retryAfterSeconds));
      await this.audit.recordStandalone({
        action: 'LOGIN_RATE_LIMITED',
        entityType: 'User',
        entityId: 'unknown',
        after: { email: dto.email.toLowerCase(), ip, retryAfterSeconds: decision.retryAfterSeconds },
        actor: { id: null, role: 'ANONYMOUS' },
      });
      throw new DomainError(429, 'LOGIN_RATE_LIMITED', 'Too many login attempts; try again later');
    }
    const result = await this.auth.login(dto.email, dto.password);
    this.limiter.succeeded(ip, dto.email);
    return result;
  }

  @Get('me')
  @ApiBearerAuth()
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'The authenticated user' })
  me(@CurrentUser() user: AuthUser) {
    return user;
  }
}
