import { SetMetadata, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

/** Marks a route as public (skips the JWT auth guard). */
export const IS_PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

/** Marks a route as requiring recent step-up auth (TOTP/re-auth). */
export const REQUIRES_STEP_UP = 'requiresStepUp';
export const RequiresStepUp = () => SetMetadata(REQUIRES_STEP_UP, true);

export interface AuthUser {
  sub: string;
  roles?: string[];
  tier?: string;
  stepUp?: boolean;
  [claim: string]: unknown;
}

/** Injects the authenticated user (set by JwtAuthGuard) into a handler param. */
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser | undefined => {
    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    return req.user;
  },
);
