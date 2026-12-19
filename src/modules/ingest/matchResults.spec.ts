// extractMatchResults against REAL factory matchUps (no mock): the shape it
// reads — matchUpType, matchUpStatus, winningSide, sides[].participantId — is
// the factory's, and a mocked engine would agree with whatever this file
// assumed.

import { ok } from 'node:assert/strict';
import { mocksEngine } from 'competition-factory';

import { extractMatchResults } from './matchResults';

function record(opts: { eventType?: string; outcomes?: any[] } = {}) {
  // Draw outcomes are honoured on a top-level drawProfile; an eventProfile's
  // drawProfiles silently ignore them, so the event's division is set after.
  const { tournamentRecord } = mocksEngine.generateTournamentRecord({
    drawProfiles: [{ drawSize: 4, eventType: opts.eventType ?? 'SINGLES', outcomes: opts.outcomes }],
    completeAllMatchUps: true,
  });
  ok(tournamentRecord.events, 'expected generated events');
  for (const event of tournamentRecord.events) {
    event.gender = 'MALE';
    event.category = { ageCategoryCode: 'U16' };
  }
  return tournamentRecord;
}

describe('extractMatchResults', () => {
  it('records every decided singles match as winner and loser person ids, with its division', () => {
    const tournamentRecord = record();
    ok(tournamentRecord.participants, 'expected generated participants');
    const personOf = new Map(tournamentRecord.participants.map((p: any) => [p.participantId, p.person?.personId]));
    const persons = new Set(personOf.values());

    const results = extractMatchResults(tournamentRecord);

    // A 4-draw: two semifinals and a final.
    expect(results).toHaveLength(3);
    for (const result of results) {
      expect(persons.has(result.winnerPersonId)).toBe(true);
      expect(persons.has(result.loserPersonId)).toBe(true);
      expect(result.winnerPersonId).not.toBe(result.loserPersonId);
      expect(result).toMatchObject({ eventType: 'SINGLES', ageCategoryCode: 'U16', gender: 'MALE' });
      expect(result.endDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('skips a walkover — it says nothing about which player is better', () => {
    const tournamentRecord = record({
      outcomes: [{ roundNumber: 1, roundPosition: 1, matchUpStatus: 'WALKOVER', winningSide: 1 }],
    });

    const results = extractMatchResults(tournamentRecord);

    // The other semifinal and the final, both played.
    expect(results).toHaveLength(2);
  });

  it('records nothing from doubles — a doubles result is between pairs', () => {
    expect(extractMatchResults(record({ eventType: 'DOUBLES' }))).toEqual([]);
  });
});
