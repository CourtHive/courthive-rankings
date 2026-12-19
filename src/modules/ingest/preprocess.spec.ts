// preprocessTournamentRecord unit tests. Uses the real factory
// `addFinishingRounds from the finishing-rounds subpath` (stamps the supplied
// match-ups in place) so the contract is verified against the actual stamping
// logic rather than a stand-in mock.

import { preprocessTournamentRecord } from './preprocess';

function buildSingleElimTournament({
  withFinishingPositionRange = false,
  withPlayoff = false,
}: { withFinishingPositionRange?: boolean; withPlayoff?: boolean } = {}) {
  // 4-position single-elim main: 2 R1 matchUps + 1 final.
  // matchUpIds are positional; only finishingPositionRange / drawPositions
  // matter for the preprocess pass.
  const stamp = (winner: number[], loser: number[]) =>
    withFinishingPositionRange ? { finishingPositionRange: { winner, loser } } : {};

  const mainStructure: any = {
    structureId: 'S-MAIN',
    stage: 'MAIN',
    positionAssignments: [
      { drawPosition: 1, participantId: 'P1' },
      { drawPosition: 2, participantId: 'P2' },
      { drawPosition: 3, participantId: 'P3' },
      { drawPosition: 4, participantId: 'P4' },
    ],
    matchUps: [
      {
        matchUpId: 'R1-1',
        roundNumber: 1,
        roundPosition: 1,
        drawPositions: [1, 2],
        winningSide: 1,
        matchUpStatus: 'COMPLETED',
        ...stamp([1, 2], [3, 4]),
      },
      {
        matchUpId: 'R1-2',
        roundNumber: 1,
        roundPosition: 2,
        drawPositions: [3, 4],
        winningSide: 1,
        matchUpStatus: 'COMPLETED',
        ...stamp([1, 2], [3, 4]),
      },
      {
        matchUpId: 'F',
        roundNumber: 2,
        roundPosition: 1,
        drawPositions: [1, 3],
        winningSide: 1,
        matchUpStatus: 'COMPLETED',
        ...stamp([1, 1], [2, 2]),
      },
    ],
  };

  const structures = [mainStructure];

  if (withPlayoff) {
    structures.push({
      structureId: 'S-PO',
      stage: 'PLAY_OFF',
      extensions: [{ name: 'playoffType', value: 'THIRD_PLACE' }],
      positionAssignments: [
        { drawPosition: 1, participantId: 'P2' },
        { drawPosition: 2, participantId: 'P4' },
      ],
      matchUps: [
        {
          matchUpId: 'PO-1',
          roundNumber: 1,
          roundPosition: 1,
          drawPositions: [1, 2],
          winningSide: 1,
          matchUpStatus: 'COMPLETED',
        },
      ],
    } as any);
  }

  return {
    tournamentId: 'T-1',
    endDate: '2026-05-24',
    participants: [
      { participantId: 'P1', person: { personId: 'P1' } },
      { participantId: 'P2', person: { personId: 'P2' } },
      { participantId: 'P3', person: { personId: 'P3' } },
      { participantId: 'P4', person: { personId: 'P4' } },
    ],
    events: [
      {
        eventId: 'E-1',
        eventName: 'Singles',
        eventType: 'SINGLES',
        entries: [
          { participantId: 'P1', entryStatus: 'DIRECT_ACCEPTANCE', entryStage: 'MAIN' },
          { participantId: 'P2', entryStatus: 'DIRECT_ACCEPTANCE', entryStage: 'MAIN' },
          { participantId: 'P3', entryStatus: 'DIRECT_ACCEPTANCE', entryStage: 'MAIN' },
          { participantId: 'P4', entryStatus: 'DIRECT_ACCEPTANCE', entryStage: 'MAIN' },
        ],
        drawDefinitions: [
          {
            drawId: 'D-1',
            entries: [
              { participantId: 'P1', entryStatus: 'DIRECT_ACCEPTANCE', entryStage: 'MAIN' },
              { participantId: 'P2', entryStatus: 'DIRECT_ACCEPTANCE', entryStage: 'MAIN' },
              { participantId: 'P3', entryStatus: 'DIRECT_ACCEPTANCE', entryStage: 'MAIN' },
              { participantId: 'P4', entryStatus: 'DIRECT_ACCEPTANCE', entryStage: 'MAIN' },
            ],
            structures,
          },
        ],
      },
    ],
  };
}

describe('preprocessTournamentRecord — finishingPositionRange backfill', () => {
  it('stamps finishingPositionRange on every MAIN matchUp when the source omitted it', () => {
    const record = buildSingleElimTournament();
    const main = record.events[0].drawDefinitions[0].structures[0];
    expect(main.matchUps[0].finishingPositionRange).toBeUndefined();

    const report = preprocessTournamentRecord(record);

    expect(report.structuresWithFinishingRoundsBackfilled).toBe(1);
    expect(main.matchUps[0].finishingPositionRange).toEqual({ winner: [1, 2], loser: [3, 4] });
    expect(main.matchUps[2].finishingPositionRange).toEqual({ winner: [1, 1], loser: [2, 2] });
  });

  it('leaves structures alone when the first matchUp already has finishingPositionRange', () => {
    const record = buildSingleElimTournament({ withFinishingPositionRange: true });
    const main = record.events[0].drawDefinitions[0].structures[0];
    const before = JSON.stringify(main.matchUps[0].finishingPositionRange);

    const report = preprocessTournamentRecord(record);

    expect(report.structuresWithFinishingRoundsBackfilled).toBe(0);
    expect(JSON.stringify(main.matchUps[0].finishingPositionRange)).toEqual(before);
  });

  it('applies the THIRD_PLACE offset so playoff matchUps map to overall positions [3,3] / [4,4]', () => {
    const record = buildSingleElimTournament({ withPlayoff: true });
    const playoff: any = record.events[0].drawDefinitions[0].structures[1];

    const report = preprocessTournamentRecord(record);

    expect(report.structuresWithFinishingRoundsBackfilled).toBe(2);
    expect(playoff.matchUps[0].finishingPositionRange).toEqual({ winner: [3, 3], loser: [4, 4] });
  });

  it('is a no-op on an empty tournament record', () => {
    expect(preprocessTournamentRecord(undefined as any)).toEqual({
      drawsBackfilled: 0,
      personsBackfilledFromParticipantId: 0,
      structuresWithFinishingRoundsBackfilled: 0,
    });
    expect(preprocessTournamentRecord({})).toEqual({
      drawsBackfilled: 0,
      personsBackfilledFromParticipantId: 0,
      structuresWithFinishingRoundsBackfilled: 0,
    });
  });

  it('skips structures with empty matchUps arrays', () => {
    const record = buildSingleElimTournament();
    record.events[0].drawDefinitions[0].structures.push({
      structureId: 'S-EMPTY',
      stage: 'MAIN',
      matchUps: [],
    } as any);

    const report = preprocessTournamentRecord(record);
    expect(report.structuresWithFinishingRoundsBackfilled).toBe(1); // only the populated MAIN
  });
});
