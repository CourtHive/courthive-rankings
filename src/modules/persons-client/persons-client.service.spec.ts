// Covers the `X-Service-Token` contract with courthive-persons.
//
// persons requires the header on every route except /health (its punch-list C2
// fix). This client had no spec; these tests exist so the header cannot be
// dropped unnoticed, and so the PERSONS_DISABLED short-circuit is not mistaken
// for the header being optional.

import { Logger } from '@nestjs/common';

import { PersonsClient } from './persons-client.service';
import type { MockInstance } from 'vitest';

function mockResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}

describe('PersonsClient', () => {
  let fetchSpy: MockInstance;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch') as any;
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    delete process.env.PERSONS_SERVICE_TOKEN;
    delete process.env.PERSONS_DISABLED;
  });

  it('sends X-Service-Token on resolve', async () => {
    process.env.PERSONS_SERVICE_TOKEN = 'sekrit';
    fetchSpy.mockResolvedValueOnce(mockResponse({ status: 'minted', personId: 'p-1' }));

    const client = new PersonsClient({ baseUrl: 'http://test-persons:3100' });
    const result = await client.resolve({} as any);

    expect(result).toEqual({ status: 'minted', personId: 'p-1' });
    expect(fetchSpy.mock.calls[0][1].headers['X-Service-Token']).toBe('sekrit');
    expect(fetchSpy.mock.calls[0][1].headers['Content-Type']).toBe('application/json');
  });

  it('sends X-Service-Token on the health probe as well', async () => {
    process.env.PERSONS_SERVICE_TOKEN = 'sekrit';
    fetchSpy.mockResolvedValueOnce(mockResponse({ status: 'ok' }));

    const client = new PersonsClient({ baseUrl: 'http://test-persons:3100' });
    await client.health();

    expect(fetchSpy.mock.calls[0][0]).toBe('http://test-persons:3100/health');
    expect(fetchSpy.mock.calls[0][1].headers['X-Service-Token']).toBe('sekrit');
  });

  it('omits the header when the secret is unset rather than sending an empty one', async () => {
    fetchSpy.mockResolvedValueOnce(mockResponse({ status: 'incomplete' }));

    const client = new PersonsClient({ baseUrl: 'http://test-persons:3100' });
    await client.resolve({} as any);

    expect(fetchSpy.mock.calls[0][1].headers).not.toHaveProperty('X-Service-Token');
  });

  it('reads the secret at call time so rotation does not need a restart', async () => {
    fetchSpy.mockResolvedValue(mockResponse({ status: 'incomplete' }));

    const client = new PersonsClient({ baseUrl: 'http://test-persons:3100' });
    await client.resolve({} as any);
    expect(fetchSpy.mock.calls[0][1].headers).not.toHaveProperty('X-Service-Token');

    process.env.PERSONS_SERVICE_TOKEN = 'rotated';
    await client.resolve({} as any);
    expect(fetchSpy.mock.calls[1][1].headers['X-Service-Token']).toBe('rotated');
  });

  // Documents a real rollout hazard rather than asserting an aspiration.
  //
  // `resolve` deliberately degrades instead of throwing — that is this repo's
  // resilience choice and is not changed here. The consequence during the
  // service-token rollout is worth naming: a WRONG or MISSING token does not
  // look like an auth failure to a rankings operator. It looks exactly like
  // persons being down — `status: 'incomplete'`, reason
  // `persons-service-unreachable`, one WARN line — and the run completes
  // "successfully" having resolved nobody. The 401 is only visible in the
  // logged message, so verify identity resolution after rotating the secret;
  // a green run is not evidence the token is right.
  it('degrades a 401 to incomplete and names the status in the warning (rollout hazard)', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    process.env.PERSONS_SERVICE_TOKEN = 'wrong';
    fetchSpy.mockResolvedValueOnce(mockResponse({ message: 'invalid or missing X-Service-Token' }, false, 401));

    const client = new PersonsClient({ baseUrl: 'http://test-persons:3100' });
    const result = await client.resolve({} as any);

    expect(result).toEqual({ status: 'incomplete', missingFields: ['persons-service-unreachable'] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('401'));
    warn.mockRestore();
  });
});
