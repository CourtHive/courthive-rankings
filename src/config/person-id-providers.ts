// How rankings tags an observed person's source ID when it asks courthive-persons to resolve it.
//
// persons matches an alias by (provider, externalId), so the provider a deployment sends must stay stable: a change
// stops new ingests matching the aliases already stored, and persons falls back to name matching or mints a
// duplicate. That is why the rules are configuration and why the boot refuses to guess them.
//
// PERSONS_ID_PROVIDER_RULES is a JSON array, tried in order; the first rule whose `pattern` matches the source ID
// wins, and a rule without a pattern matches every ID:
//
//   [{ "pattern": "^\\d{3,8}$", "provider": "RATINGS" }, { "provider": "CLUB" }]
//
// An empty array tags every ID with the tournament's organisation (`unifiedTournamentId.organisation.organisationId`),
// which is the right default for a new deployment.

export interface PersonIdProviderRule {
  pattern?: RegExp;
  provider: string;
}

export const PERSON_ID_PROVIDER_RULES_ENV = 'PERSONS_ID_PROVIDER_RULES';

/** The provider when no rule matches and the tournament names no organisation. */
export const UNKNOWN_PROVIDER = 'UNKNOWN';

const cache = new Map<string, PersonIdProviderRule[]>();

/** Parse the rules. Unset means none (tag by organisation); malformed throws, naming what is wrong. */
export function parsePersonIdProviderRules(raw: string | undefined): PersonIdProviderRule[] {
  if (raw === undefined || raw.trim() === '') return [];
  const cached = cache.get(raw);
  if (cached) return cached;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`courthive-rankings: ${PERSON_ID_PROVIDER_RULES_ENV} is not valid JSON`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`courthive-rankings: ${PERSON_ID_PROVIDER_RULES_ENV} must be a JSON array of rules`);
  }
  const rules = parsed.map((entry, i): PersonIdProviderRule => {
    const where = `${PERSON_ID_PROVIDER_RULES_ENV}[${i}]`;
    if (!entry || typeof entry !== 'object') throw new Error(`courthive-rankings: ${where} must be an object`);
    const { pattern, provider } = entry as { pattern?: unknown; provider?: unknown };
    if (typeof provider !== 'string' || !provider.trim()) {
      throw new Error(`courthive-rankings: ${where}.provider must be a non-empty string`);
    }
    if (pattern === undefined) return { provider };
    if (typeof pattern !== 'string') throw new Error(`courthive-rankings: ${where}.pattern must be a string`);
    try {
      return { pattern: new RegExp(pattern), provider };
    } catch {
      throw new Error(`courthive-rankings: ${where}.pattern is not a valid regular expression`);
    }
  });
  cache.set(raw, rules);
  return rules;
}

/**
 * Boot check. When persons is in use, the rules must be stated, even as `[]`: a deployment that already tags IDs
 * one way must not start tagging them another because a variable went missing.
 */
export function assertPersonIdProviderRules(env: Record<string, string | undefined> = process.env): void {
  if (env.PERSONS_DISABLED === 'true') return;
  if (env[PERSON_ID_PROVIDER_RULES_ENV] === undefined) {
    throw new Error(
      `courthive-rankings: ${PERSON_ID_PROVIDER_RULES_ENV} is required while courthive-persons is in use. It decides ` +
        'how source person IDs are tagged, and persons matches aliases by that tag. Set it to [] to tag every ID ' +
        "with the tournament's organisation, or set PERSONS_DISABLED=true.",
    );
  }
  parsePersonIdProviderRules(env[PERSON_ID_PROVIDER_RULES_ENV]);
}

/** The provider for one source ID: the first matching rule, else the organisation, else UNKNOWN. */
export function providerForPersonId(
  personId: string,
  rules: PersonIdProviderRule[],
  organisationId: string | undefined,
): string {
  for (const rule of rules) {
    if (!rule.pattern || rule.pattern.test(personId)) return rule.provider;
  }
  return organisationId || UNKNOWN_PROVIDER;
}
