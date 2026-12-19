// ComputeService against the REAL factory. No double: the defect this guards against was a call the factory had
// stopped answering, in a service whose only tests of the call replaced it.

import { fixtures, mocksEngine } from 'competition-factory';

import { ComputeService } from './compute.service';

function finishedTournament(): any {
  const { tournamentRecord } = mocksEngine.generateTournamentRecord({
    drawProfiles: [{ drawSize: 8, eventType: 'SINGLES' }],
    completeAllMatchUps: true,
    setState: false,
    startDate: '2026-11-02',
    endDate: '2026-11-08',
  } as any);
  return tournamentRecord;
}

const basic = (fixtures as any).policies.POLICY_RANKING_POINTS_BASIC.rankingPoints;

describe('ComputeService (real factory)', () => {
  const service = new ComputeService();

  it('computes awards from the record it is handed, holding no engine state', () => {
    const result = service.compute({
      tournamentRecord: finishedTournament(),
      policyDefinitions: { rankingPoints: basic },
    });
    expect(result.error).toBeUndefined();
    // the detector looked at something: a finished eight-player draw pays its placed players
    expect(result.awards.length).toBeGreaterThan(0);
    expect(Math.max(...result.awards.map((award) => award.points))).toBe(
      basic.awardProfiles[0].finishingPositionRanges['1'],
    );
  });

  it('two records in a row are each scored on their own', () => {
    const first = finishedTournament();
    const second = finishedTournament();
    const a = service.compute({ tournamentRecord: first, policyDefinitions: { rankingPoints: basic } });
    const b = service.compute({ tournamentRecord: second, policyDefinitions: { rankingPoints: basic } });
    const people = (record: any) => new Set(record.participants.map((p: any) => p.person?.personId));
    for (const award of a.awards) expect(people(first).has(award.personId)).toBe(true);
    for (const award of b.awards) expect(people(second).has(award.personId)).toBe(true);
  });

  it("labels each award with the policy's own points authority, and pays by the policy's own table", () => {
    const provider = {
      ...basic,
      pointsAuthority: 'CLUB',
      awardProfiles: [
        {
          ...basic.awardProfiles[0],
          finishingPositionRanges: { ...basic.awardProfiles[0].finishingPositionRanges, 1: 500 },
        },
        ...basic.awardProfiles.slice(1),
      ],
    };
    const result = service.compute({
      tournamentRecord: finishedTournament(),
      policyDefinitions: { rankingPoints: provider },
    });
    expect(result.awards.length).toBeGreaterThan(0);
    expect(new Set(result.awards.map((award) => award.pointsAuthority))).toEqual(new Set(['CLUB']));
    expect(Math.max(...result.awards.map((award) => award.points))).toBe(500);
  });

  it('names a factory error instead of reporting an object', () => {
    const result = service.compute({ tournamentRecord: undefined, policyDefinitions: { rankingPoints: basic } });
    expect(result.awards).toEqual([]);
    expect(result.error).toMatch(/MISSING_TOURNAMENT/);
    expect(result.error).not.toContain('[object');
  });
});
