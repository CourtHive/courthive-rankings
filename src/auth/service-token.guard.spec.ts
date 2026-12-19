import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { loadServiceAuthConfig } from './service-auth.config';
import { ServiceTokenGuard } from './service-token.guard';
import { IS_PUBLIC_KEY } from './public.decorator';

function contextWith(headers: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ headers }) }),
    getHandler: () => () => undefined,
    getClass: () => class {},
  } as unknown as ExecutionContext;
}

function guardWith(config: { token: string; disabled: boolean }, isPublic = false): ServiceTokenGuard {
  const reflector = { getAllAndOverride: vi.fn().mockReturnValue(isPublic) } as unknown as Reflector;
  return new ServiceTokenGuard(reflector, config);
}

describe('loadServiceAuthConfig — fail-closed (A3)', () => {
  it('THROWS when RANKINGS_SERVICE_TOKEN is unset and auth is not explicitly disabled', () => {
    expect(() => loadServiceAuthConfig({})).toThrow(/RANKINGS_SERVICE_TOKEN is required/);
  });

  it('THROWS on an empty-string token — an empty secret is not a secret', () => {
    expect(() => loadServiceAuthConfig({ RANKINGS_SERVICE_TOKEN: '' })).toThrow(/RANKINGS_SERVICE_TOKEN is required/);
  });

  it('does NOT infer the opt-out from NODE_ENV — development and test still require a token', () => {
    expect(() => loadServiceAuthConfig({ NODE_ENV: 'development' })).toThrow(/RANKINGS_SERVICE_TOKEN is required/);
    expect(() => loadServiceAuthConfig({ NODE_ENV: 'test' })).toThrow(/RANKINGS_SERVICE_TOKEN is required/);
  });

  it('opts out only on the EXACT string "true"', () => {
    expect(() => loadServiceAuthConfig({ RANKINGS_AUTH_DISABLED: 'TRUE' })).toThrow();
    expect(() => loadServiceAuthConfig({ RANKINGS_AUTH_DISABLED: '1' })).toThrow();
    expect(() => loadServiceAuthConfig({ RANKINGS_AUTH_DISABLED: 'yes' })).toThrow();
    expect(loadServiceAuthConfig({ RANKINGS_AUTH_DISABLED: 'true' })).toEqual({ token: '', disabled: true });
  });

  it('does not read the PERSONS_ variables — rankings has its own secret', () => {
    expect(() => loadServiceAuthConfig({ PERSONS_SERVICE_TOKEN: 's3cret', PERSONS_AUTH_DISABLED: 'true' })).toThrow(
      /RANKINGS_SERVICE_TOKEN is required/,
    );
  });

  it('returns the token when set', () => {
    expect(loadServiceAuthConfig({ RANKINGS_SERVICE_TOKEN: 's3cret' })).toEqual({ token: 's3cret', disabled: false });
  });
});

describe('ServiceTokenGuard', () => {
  const config = { token: 'correct-horse-battery-staple', disabled: false };

  it('admits a request carrying the exact token', () => {
    expect(guardWith(config).canActivate(contextWith({ 'x-service-token': config.token }))).toBe(true);
  });

  it('rejects a missing token', () => {
    expect(() => guardWith(config).canActivate(contextWith({}))).toThrow(UnauthorizedException);
  });

  it('rejects a wrong token', () => {
    expect(() => guardWith(config).canActivate(contextWith({ 'x-service-token': 'nope' }))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects a token that is a PREFIX of the real one', () => {
    expect(() => guardWith(config).canActivate(contextWith({ 'x-service-token': config.token.slice(0, -1) }))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects a repeated header (array value) rather than picking an element', () => {
    expect(() => guardWith(config).canActivate(contextWith({ 'x-service-token': ['wrong', config.token] }))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects a non-string header value without throwing a TypeError', () => {
    expect(() => guardWith(config).canActivate(contextWith({ 'x-service-token': 42 }))).toThrow(UnauthorizedException);
  });

  it('does not accept the token in an Authorization header instead', () => {
    expect(() => guardWith(config).canActivate(contextWith({ authorization: `Bearer ${config.token}` }))).toThrow(
      UnauthorizedException,
    );
  });

  it('admits any request when auth is explicitly disabled', () => {
    expect(guardWith({ token: '', disabled: true }).canActivate(contextWith({}))).toBe(true);
  });

  it('admits a @Public() route without a token', () => {
    expect(guardWith(config, true).canActivate(contextWith({}))).toBe(true);
  });

  it('reads the public flag from handler AND class metadata', () => {
    const reflector = { getAllAndOverride: vi.fn().mockReturnValue(false) } as unknown as Reflector;
    const guard = new ServiceTokenGuard(reflector, config);
    expect(() => guard.canActivate(contextWith({}))).toThrow(UnauthorizedException);
    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(IS_PUBLIC_KEY, [expect.anything(), expect.anything()]);
  });
});
