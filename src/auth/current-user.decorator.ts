import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { AuthUser } from '../common/request-context';

export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthUser => {
  return ctx.switchToHttp().getRequest().user as AuthUser;
});
