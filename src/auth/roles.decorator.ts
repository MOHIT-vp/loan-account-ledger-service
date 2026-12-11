import { SetMetadata } from '@nestjs/common';
import type { AuthUser } from '../common/request-context';

export type Role = AuthUser['role'];
export const ROLES_KEY = 'roles';
export const IS_PUBLIC_KEY = 'isPublic';

/** Roles allowed to call a route. Routes without @Roles (and not @Public) are denied by default. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
