import { PoliciesService, PolicyResolutionError, resolveLevelFromTier } from './policies.service';
import { policyRegistry } from './factory-bridge';

const AMS = 'http://ams.test';
const PROVIDER_ID = '1d18e15a-6bd7-4766-ac65-0fcab034dcf4';

const betaRecord = {
  tournamentId: 't1',
  unifiedTournamentId: { organisation: { organisationId: 'BETA' } },
  tournamentTier: { system: 'BETA', value: 'MAJOR' },
};

const betaPolicy = {
  policyId: 'policy-beta',
  providerId: PROVIDER_ID,
  policyType: 'rankingPoints',
  name: 'BETA_RANKING_POINTS',
  version: '1.1.0',
  definition: {
    policyName: 'BETA Ranking Points 2026',
    policyVersion: '1.1.0',
    pointsAuthority: 'BETA',
    tierToLevel: { BETA: { MAJOR: 1, PREMIER: 2 } },
    aggregationRules: { rollingPeriodDays: 730 },
    awardProfiles: [{ profileName: 'BETA Main Draw', levels: [1, 2] }],
  },
};

function answer(body: unknown, status = 200) {
  return vi.fn().mockResolvedValue({ ok: status >= 200 && status < 300, status, json: async () => body });
}

describe('PoliciesService', () => {
  const originalFetch = globalThis.fetch;
  const saved = {
    AMS_BASE_URL: process.env.AMS_BASE_URL,
    AMS_SERVICE_TOKEN: process.env.AMS_SERVICE_TOKEN,
    CFS_BASE_URL: process.env.CFS_BASE_URL,
  };

  beforeEach(() => {
    process.env.AMS_BASE_URL = AMS;
    process.env.AMS_SERVICE_TOKEN = 'service-secret';
    delete process.env.CFS_BASE_URL;
    policyRegistry.clear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    policyRegistry.clear();
  });

  describe("resolvePolicy — a tournament is scored by its provider's own policy", () => {
    it('asks AMS for the provider by the abbreviation the record carries, with the service token', async () => {
      const fetchMock = answer({
        provider: { providerId: PROVIDER_ID, organisationAbbreviation: 'BETA' },
        policy: betaPolicy,
      });
      globalThis.fetch = fetchMock as any;

      const resolved = await new PoliciesService().resolvePolicy(betaRecord);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(`${AMS}/policies/resolved?provider=BETA&policyType=rankingPoints`);
      expect(init.headers).toEqual({ 'x-service-token': 'service-secret' });

      // keyed by the row's identifier and version, not the definition's display name
      expect(resolved.policyName).toBe('BETA_RANKING_POINTS');
      expect(resolved.policyVersion).toBe('1.1.0');
      expect(resolved.policyId).toBe('policy-beta');
      expect(resolved.policyOwnerId).toBe(PROVIDER_ID);
      expect(resolved.rollingPeriodDays).toBe(730);
      expect(resolved.level).toBe(1);
      // the definition handed to the factory is the provider's, its points authority included
      expect(resolved.policyDefinitions.rankingPoints).toMatchObject({
        policyName: 'BETA Ranking Points 2026',
        pointsAuthority: 'BETA',
        awardProfiles: [{ profileName: 'BETA Main Draw', levels: [1, 2] }],
      });
    });

    it('scores a provider that owns no ranking-points policy with the engine default', async () => {
      globalThis.fetch = answer({
        provider: { providerId: PROVIDER_ID, organisationAbbreviation: 'BETA' },
        policy: null,
      }) as any;
      const resolved = await new PoliciesService().resolvePolicy(betaRecord);
      expect(resolved.policyDefinitions.rankingPoints.awardProfiles).toBeDefined();
      expect(resolved.policyId).toBeUndefined();
      expect(resolved.policyOwnerId).toBeUndefined();
      expect(resolved.policyName).not.toBe('BETA_RANKING_POINTS');
    });

    it('scores an organisation AMS does not know with the engine default', async () => {
      globalThis.fetch = answer({ provider: null, policy: null }) as any;
      const resolved = await new PoliciesService().resolvePolicy(betaRecord);
      expect(resolved.policyId).toBeUndefined();
      expect(resolved.policyDefinitions.rankingPoints.awardProfiles).toBeDefined();
    });

    // What this replaced: a policy registered under the organisation's name in the process-global registry scored
    // that organisation's events, which made a CourtHive template named 'ATP' the scorer of ATP events.
    it('never scores from the process-global registry, whatever is registered under the organisation name', async () => {
      policyRegistry.register({
        policyType: 'rankingPoints',
        name: 'BETA',
        version: '1.0',
        definition: { policyName: 'A template named for the body', awardProfiles: [{ profileName: 'template' }] },
      });
      globalThis.fetch = answer({ provider: null, policy: null }) as any;
      const resolved = await new PoliciesService().resolvePolicy(betaRecord);
      expect(resolved.policyName).not.toBe('A template named for the body');
      expect(resolved.policyDefinitions.rankingPoints.awardProfiles[0].profileName).not.toBe('template');
    });

    it('returns the engine default without asking when the record names no organisation', async () => {
      const fetchMock = answer({});
      globalThis.fetch = fetchMock as any;
      const resolved = await new PoliciesService().resolvePolicy({ tournamentId: 't1' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(resolved.policyName).toBeDefined();
      expect(resolved.policyDefinitions.rankingPoints.awardProfiles).toBeDefined();
      expect(resolved.level).toBeUndefined();
    });

    it('returns the engine default without asking when no AMS is configured', async () => {
      delete process.env.AMS_BASE_URL;
      const fetchMock = answer({});
      globalThis.fetch = fetchMock as any;
      const resolved = await new PoliciesService().resolvePolicy(betaRecord);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(resolved.policyId).toBeUndefined();
    });
  });

  describe('resolvePolicy — failing closed', () => {
    const service = () => new PoliciesService();

    it('throws when AMS is configured and cannot be reached: the default is never a fallback for a failed lookup', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) as any;
      await expect(service().resolvePolicy(betaRecord)).rejects.toBeInstanceOf(PolicyResolutionError);
      await expect(service().resolvePolicy(betaRecord)).rejects.toThrow(/BETA.*ECONNREFUSED/);
    });

    it.each([401, 409, 500, 503])('throws on HTTP %i', async (status) => {
      globalThis.fetch = answer({ message: 'no' }, status) as any;
      await expect(service().resolvePolicy(betaRecord)).rejects.toThrow(new RegExp(`HTTP ${status}`));
    });

    it('throws when AMS is configured without a service token, before any request', async () => {
      delete process.env.AMS_SERVICE_TOKEN;
      const fetchMock = answer({});
      globalThis.fetch = fetchMock as any;
      await expect(service().resolvePolicy(betaRecord)).rejects.toThrow(/AMS_SERVICE_TOKEN/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws on an answer that is not shaped like one', async () => {
      for (const body of [null, {}, { policies: [] }, 'ok']) {
        globalThis.fetch = answer(body) as any;
        await expect(service().resolvePolicy(betaRecord)).rejects.toBeInstanceOf(PolicyResolutionError);
      }
    });

    it('throws when AMS answers with a policy of another type', async () => {
      globalThis.fetch = answer({
        provider: { providerId: PROVIDER_ID, organisationAbbreviation: 'BETA' },
        policy: { ...betaPolicy, policyType: 'seeding' },
      }) as any;
      await expect(service().resolvePolicy(betaRecord)).rejects.toThrow(/seeding/);
    });
  });

  describe('onApplicationBootstrap', () => {
    it('makes no request: nothing is read into the process-global registry at boot', () => {
      const fetchMock = answer({ policies: [betaPolicy] });
      globalThis.fetch = fetchMock as any;
      new PoliciesService().onApplicationBootstrap();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(policyRegistry.lookup({ policyType: 'rankingPoints', name: 'BETA_RANKING_POINTS' })).toBeUndefined();
    });

    // CFS stopped hosting policies when they moved to AMS (CFS #988, 2026-09-23).
    it('names the move, and asks nobody, when only CFS_BASE_URL is set', () => {
      delete process.env.AMS_BASE_URL;
      process.env.CFS_BASE_URL = 'http://cfs.test';
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock as any;
      const service = new PoliciesService();
      const warn = vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      service.onApplicationBootstrap();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/AMS_BASE_URL/));
    });

    it('says at boot that ingest will fail when AMS is set without a service token', () => {
      delete process.env.AMS_SERVICE_TOKEN;
      const service = new PoliciesService();
      const error = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
      service.onApplicationBootstrap();
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/AMS_SERVICE_TOKEN/));
    });

    it('boots without AMS, and with AMS but no service token', () => {
      delete process.env.AMS_SERVICE_TOKEN;
      expect(() => new PoliciesService().onApplicationBootstrap()).not.toThrow();
      delete process.env.AMS_BASE_URL;
      expect(() => new PoliciesService().onApplicationBootstrap()).not.toThrow();
    });
  });
});

describe('resolveLevelFromTier', () => {
  const policy = { tierToLevel: { BETA: { MAJOR: 1, PREMIER: 2 } } };

  it('maps a tier through the policy', () => {
    expect(resolveLevelFromTier({ system: 'BETA', value: 'PREMIER' }, policy)).toBe(2);
  });

  it('falls back to the tier numericRank when the policy has no mapping', () => {
    expect(resolveLevelFromTier({ system: 'OTHER', value: 'X', numericRank: 4 }, policy)).toBe(4);
  });

  it('is undefined without a tier system and value', () => {
    expect(resolveLevelFromTier(undefined, policy)).toBeUndefined();
    expect(resolveLevelFromTier({ system: 'BETA' }, policy)).toBeUndefined();
  });
});
