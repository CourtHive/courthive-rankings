// Unit cover for the calendar-day helpers.
//
// These are pure functions, so they belong in the FAST suite — but note what
// that means and does not mean. `dateColumnToIso`'s Date branch is now
// unreachable through a repository, because the `date` type parser in
// `config/postgres-pool.ts` means a `date` column never arrives as a Date. It
// is the second line of defence for a caller that built its own `pg` client,
// and second lines of defence are exactly the code that rots untested.
//
// The end-to-end claim — that a real `date` column survives a real driver in a
// real timezone — is `src/tests/integration/calendarDate.integration.spec.ts`
// plus the `TZ=Pacific/Auckland` CI leg. Nothing here replaces that; a pure
// function cannot fail for node-postgres's reasons.

import { dateColumnToIso, utcDay } from './calendarDate';

describe('utcDay', () => {
  it('takes the UTC calendar day of an instant', () => {
    // 23:30 UTC on the 14th. Any process east of UTC is already on the 15th
    // locally, and `utcDay` must still answer with the UTC day — that is the
    // whole of what it promises.
    expect(utcDay(new Date('2005-03-14T23:30:00Z'))).toBe('2005-03-14');
  });

  it('does not round a late-evening UTC instant into the next day', () => {
    expect(utcDay(new Date('2005-03-14T00:00:00Z'))).toBe('2005-03-14');
    expect(utcDay(new Date('2005-03-15T00:00:00Z'))).toBe('2005-03-15');
  });
});

describe('dateColumnToIso', () => {
  it('passes a string through — the normal case once the type parser is registered', () => {
    expect(dateColumnToIso('2005-03-14')).toBe('2005-03-14');
  });

  it('returns null for null and undefined, rather than the string "null"', () => {
    expect(dateColumnToIso(null)).toBeNull();
    expect(dateColumnToIso(undefined)).toBeNull();
  });

  it('reads LOCAL components off a Date, in whatever zone this process runs', () => {
    // `new Date(y, m, d)` is the LOCAL-midnight constructor — the same shape
    // node-postgres builds a `date` column into. So this assertion is
    // timezone-INDEPENDENT by construction: whatever zone the suite runs under,
    // this Date is local midnight on 14 March and the answer must be
    // '2005-03-14'.
    //
    // The naive form is what this exists to replace: east of UTC,
    // `.toISOString().slice(0, 10)` on this same value yields '2005-03-13'.
    const localMidnight = new Date(2005, 2, 14);
    expect(dateColumnToIso(localMidnight)).toBe('2005-03-14');
  });

  it('zero-pads single-digit months and days', () => {
    // '2005-3-4' is not a date this ecosystem can compare, sort or send to
    // Postgres, and a missing pad is the classic way to produce one.
    expect(dateColumnToIso(new Date(2005, 0, 4))).toBe('2005-01-04');
  });
});
