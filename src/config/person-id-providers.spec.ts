import { describe, expect, it } from 'vitest';

import {
  UNKNOWN_PROVIDER,
  assertPersonIdProviderRules,
  parsePersonIdProviderRules,
  providerForPersonId,
} from './person-id-providers';

describe('parsePersonIdProviderRules', () => {
  it('reads unset or blank as no rules', () => {
    expect(parsePersonIdProviderRules(undefined)).toEqual([]);
    expect(parsePersonIdProviderRules('  ')).toEqual([]);
    expect(parsePersonIdProviderRules('[]')).toEqual([]);
  });

  it('compiles patterns and keeps the order', () => {
    const rules = parsePersonIdProviderRules('[{"pattern":"^\\\\d{3,8}$","provider":"RATINGS"},{"provider":"CLUB"}]');
    expect(rules.map((r) => r.provider)).toEqual(['RATINGS', 'CLUB']);
    expect(rules[0].pattern?.test('1234567')).toBe(true);
    expect(rules[1].pattern).toBeUndefined();
  });

  it.each([
    ['not json', /not valid JSON/],
    ['{"provider":"X"}', /must be a JSON array/],
    ['[null]', /\[0\] must be an object/],
    ['[{"pattern":"x"}]', /\[0\]\.provider must be a non-empty string/],
    ['[{"provider":" "}]', /\[0\]\.provider must be a non-empty string/],
    ['[{"provider":"X","pattern":7}]', /\[0\]\.pattern must be a string/],
    ['[{"provider":"X","pattern":"("}]', /\[0\]\.pattern is not a valid regular expression/],
  ])('refuses %s', (raw, message) => {
    expect(() => parsePersonIdProviderRules(raw)).toThrow(message);
  });
});

describe('providerForPersonId', () => {
  const rules = parsePersonIdProviderRules('[{"pattern":"^\\\\d{3,8}$","provider":"RATINGS"},{"provider":"CLUB"}]');

  // A deployment that tagged numeric IDs one way and everything else another keeps doing exactly that.
  it('takes the first matching rule, and a rule without a pattern matches everything', () => {
    expect(providerForPersonId('1234567', rules, 'ORG')).toBe('RATINGS');
    expect(providerForPersonId('ACME0001', rules, 'ORG')).toBe('CLUB');
    expect(providerForPersonId('12', rules, 'ORG')).toBe('CLUB');
  });

  it('falls back to the organisation, then to UNKNOWN', () => {
    expect(providerForPersonId('anything', [], 'ORG')).toBe('ORG');
    expect(providerForPersonId('anything', [], undefined)).toBe(UNKNOWN_PROVIDER);
    const numericOnly = parsePersonIdProviderRules('[{"pattern":"^\\\\d+$","provider":"RATINGS"}]');
    expect(providerForPersonId('ACME0001', numericOnly, 'ORG')).toBe('ORG');
  });
});

describe('assertPersonIdProviderRules', () => {
  it('refuses to boot with persons in use and no rules stated', () => {
    expect(() => assertPersonIdProviderRules({})).toThrow(/PERSONS_ID_PROVIDER_RULES is required/);
  });

  it('accepts [] as a stated choice, and anything when persons is disabled', () => {
    expect(() => assertPersonIdProviderRules({ PERSONS_ID_PROVIDER_RULES: '[]' })).not.toThrow();
    expect(() => assertPersonIdProviderRules({ PERSONS_DISABLED: 'true' })).not.toThrow();
  });

  it('refuses malformed rules at boot, not at the first ingest', () => {
    expect(() => assertPersonIdProviderRules({ PERSONS_ID_PROVIDER_RULES: '{' })).toThrow(/not valid JSON/);
  });
});
