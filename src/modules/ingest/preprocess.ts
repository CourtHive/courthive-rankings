/**
 * preprocessTournamentRecord — best-effort backfill of three CODES gaps
 * that cause the factory's `getTournamentPointAwards` to silently emit
 * zero awards for an otherwise complete tournament.
 *
 * Gaps 1 and 2 were observed against one provider's production data (12
 * tournaments, 2026-03 → 2026-06) where 2 of 12 tournaments
 * produced 0 awards despite hundreds of completed matchUps. Diagnosed
 * 2026-06-03; see the design notes.
 * Gap 3 was observed against a national championship record
 * the same day: 5 events, 131 participants, 76 winning matchUps, still
 * 0 awards until `addFinishingRounds` was applied per structure.
 *
 * ── Gap 1: drawDefinition.entries missing ──────────────────────────
 *
 * Some exports populate `event.entries` but leave `drawDefinition.entries`
 * empty. The factory's processDrawEntries (factory/src/query/participants/
 * getParticipantEntries.ts:324) falls back only as far as
 * `flight?.drawEntries` and then stops; downstream the participants list
 * is filtered to `p.draws?.length > 0` and finds nothing.
 *
 * Mitigation: for any draw with empty entries, synthesize them from
 * `event.entries` filtered to the participantIds that appear in the
 * draw's `positionAssignments`. These two sets are 1:1 for ACME (and
 * for any CODES record where the event entries are the authoritative
 * source of draw participation, which is the common case).
 *
 * ── Gap 2: participant.person.personId missing ─────────────────────
 *
 * Some exports include the participant + name + sex but drop the
 * `person.personId` field. `getTournamentPointAwards` keys its
 * personPoints output map by personId, so participants without one are
 * filtered out and contribute zero awards.
 *
 * Mitigation: when `person.personId` is absent but the participant has
 * a participantId, copy participantId → person.personId. For ACME the
 * two are identical anywhere personId IS present (verified across all
 * 10 working tournaments) and the participantIds for the gap cases
 * (e.g. `ACME0001`...`ACME0110` on 3/14) are stable per-
 * tournament identifiers that at least preserve intra-tournament point
 * attribution. Cross-tournament identity is forfeit when the source
 * never carried a ratings ID — that's a data-quality issue at the upload
 * boundary, not something this preprocessor can recover.
 *
 * ── Gap 3: matchUp.finishingPositionRange missing ──────────────────
 *
 * The factory's awards engine reads `matchUp.finishingPositionRange`
 * (shape: `{ winner: [n,m], loser: [n,m] }`) to bucket each player's
 * result. Factory-generated draws stamp this at generation time via
 * `addFinishingRounds`. Hand-assembled / externally-authored records
 * typically lack it: `addStructureParticipation`
 * (factory/src/query/matchUps/addStructureParticipation.ts:55-56)
 * defaults to `{ winner: [], loser: [] }`, every participation
 * accumulates an empty range, accessor lookup misses, awardPoints = 0.
 *
 * Mitigation: walk every MAIN and PLAY_OFF structure; when the first
 * matchUp has no `finishingPositionRange`, call
 * `addFinishingRounds` on its matchUps. For PLAY_OFF
 * structures, derive `finishingPositionOffset` from the
 * `playoffType` extension so playoff matchUps map to the OVERALL
 * event finishing positions (e.g. THIRD_PLACE → offset 2, so the
 * playoff winner gets [3,3] not [1,1]). Structures already carrying
 * `finishingPositionRange` are left untouched — factory-generated
 * draws will see this pass as a no-op.
 *
 * All three passes mutate the record in place; all three are no-ops
 * when the relevant field is already populated.
 */

import { Logger } from '@nestjs/common';
import { addFinishingRounds } from 'competition-factory/finishing-rounds';

type AnyRecord = any;

interface PreprocessReport {
  drawsBackfilled: number;
  personsBackfilledFromParticipantId: number;
  structuresWithFinishingRoundsBackfilled: number;
}

export function preprocessTournamentRecord(tournamentRecord: AnyRecord, logger?: Logger): PreprocessReport {
  const report: PreprocessReport = {
    drawsBackfilled: 0,
    personsBackfilledFromParticipantId: 0,
    structuresWithFinishingRoundsBackfilled: 0,
  };
  if (!tournamentRecord) return report;

  report.drawsBackfilled = backfillDrawEntries(tournamentRecord);
  report.personsBackfilledFromParticipantId = backfillPersonIdsFromParticipantIds(tournamentRecord);
  report.structuresWithFinishingRoundsBackfilled = backfillFinishingPositionRanges(tournamentRecord);

  const touched =
    report.drawsBackfilled ||
    report.personsBackfilledFromParticipantId ||
    report.structuresWithFinishingRoundsBackfilled;

  if (logger && touched) {
    logger.log(
      `preprocess: backfilled ${report.drawsBackfilled} drawDefinition.entries arrays, ` +
        `${report.personsBackfilledFromParticipantId} person.personId values, ` +
        `${report.structuresWithFinishingRoundsBackfilled} structures with finishingPositionRange`,
    );
  }

  return report;
}

/** Pass 1 — synthesize drawDefinition.entries from event.entries + positionAssignments. */
function backfillDrawEntries(tournamentRecord: AnyRecord): number {
  let backfilled = 0;
  for (const event of tournamentRecord.events ?? []) {
    const eventEntries: any[] = event.entries ?? [];
    if (!eventEntries.length) continue;
    for (const draw of event.drawDefinitions ?? []) {
      if (draw.entries && draw.entries.length) continue;
      const positionParticipantIds = collectPositionParticipantIds(draw);
      if (positionParticipantIds.size === 0) continue;
      draw.entries = eventEntries.filter((e) => positionParticipantIds.has(e?.participantId));
      if (draw.entries.length > 0) backfilled += 1;
    }
  }
  return backfilled;
}

function collectPositionParticipantIds(draw: AnyRecord): Set<string> {
  const ids = new Set<string>();
  for (const structure of draw.structures ?? []) {
    for (const pa of structure.positionAssignments ?? []) {
      if (pa?.participantId) ids.add(pa.participantId);
    }
  }
  return ids;
}

/** Pass 2 — copy participantId → person.personId when the latter is missing. */
function backfillPersonIdsFromParticipantIds(tournamentRecord: AnyRecord): number {
  let backfilled = 0;
  for (const participant of tournamentRecord.participants ?? []) {
    if (!participant?.participantId) continue;
    if (!participant.person) participant.person = {};
    if (!participant.person.personId) {
      participant.person.personId = participant.participantId;
      backfilled += 1;
    }
  }
  return backfilled;
}

/**
 * Pass 3 — stamp `finishingPositionRange` on MAIN and PLAY_OFF matchUps
 * when the source omitted them. Detects already-stamped structures by
 * checking the first matchUp; if it carries a `finishingPositionRange`
 * the structure is left untouched and the count is not incremented.
 *
 * For PLAY_OFF structures, `finishingPositionOffset` is derived from
 * the structure's `playoffType` extension so playoff matchUps map to
 * their OVERALL event finishing positions. The BETA source only emits
 * `THIRD_PLACE` (positions 1-2 owned by the final, offset 2 maps the
 * playoff matchUp's winner to [3,3] and loser to [4,4]). Other
 * playoff types fall back to offset 0 — the factory's own generators
 * stamp those records, so this branch is dead code in practice and
 * exists only to keep us safe if a new playoff type appears upstream.
 */
function backfillFinishingPositionRanges(tournamentRecord: AnyRecord): number {
  let backfilled = 0;
  for (const event of tournamentRecord.events ?? []) {
    for (const draw of event.drawDefinitions ?? []) {
      for (const structure of draw.structures ?? []) {
        if (structure.stage !== 'MAIN' && structure.stage !== 'PLAY_OFF') continue;
        const matchUps: any[] = structure.matchUps ?? [];
        if (!matchUps.length) continue;
        if (matchUps[0]?.finishingPositionRange) continue; // already stamped — leave it alone
        if (structure.stage === 'PLAY_OFF') {
          const playoffType = (structure.extensions ?? []).find((x: any) => x?.name === 'playoffType')?.value;
          const finishingPositionOffset = playoffType === 'THIRD_PLACE' ? 2 : 0;
          addFinishingRounds({ matchUps, finishingPositionOffset });
        } else {
          addFinishingRounds({ matchUps });
        }
        backfilled += 1;
      }
    }
  }
  return backfilled;
}
