// Service-to-service auth for courthive-rankings' WRITE routes.
//
// The same shape as courthive-persons' guard, deliberately: one mechanism for
// the internal services to learn, rotate and audit (2026-10-20, D5 of
// the design notes).
//
// Registered GLOBALLY (`APP_GUARD` in app.module.ts). A per-controller opt-in
// is a mechanism where adding a controller silently ships an unauthenticated
// write route; global means a new route is guarded until it opts OUT with
// `@Public()`, which is a visible, reviewable act.
//
// What is public: every GET. They are already served to the internet through
// CFS's RankingsProxyController (GET-only, `/api/rankings/*`), so guarding them
// here would only break that proxy. What is guarded: POST /tournaments/ingest,
// POST /tournaments/:id/reprocess, POST /rankings/snapshots — and anything added
// later that does not say otherwise.
//
// Callers present the shared secret as `X-Service-Token`: CFS's
// rankings-webhook and bin/ingest-dir.mjs. Defence in depth behind the network
// boundary (rankings has no external ingress), not a replacement for it.

import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import type { ServiceAuthConfig } from './service-auth.config';
import { SERVICE_AUTH_CONFIG } from './service-auth.tokens';
import { IS_PUBLIC_KEY } from './public.decorator';

/**
 * Constant-time string comparison. A shared secret checked with `!==` leaks
 * its prefix through response timing; over enough requests that is a
 * recoverable secret. Compares every byte regardless of where they diverge.
 */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

@Injectable()
export class ServiceTokenGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(SERVICE_AUTH_CONFIG) private readonly config: ServiceAuthConfig,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    if (this.config.disabled) return true;

    const request = context.switchToHttp().getRequest<{ headers?: Record<string, unknown> }>();
    const provided = request?.headers?.['x-service-token'];

    // A repeated header arrives as an array. Reject rather than picking an
    // element — a caller sending two tokens is not a caller we understand.
    if (typeof provided !== 'string' || !safeEqual(provided, this.config.token)) {
      throw new UnauthorizedException('invalid or missing X-Service-Token');
    }

    return true;
  }
}
