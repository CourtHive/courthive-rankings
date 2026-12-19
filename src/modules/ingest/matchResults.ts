// Who beat whom in a tournament record: the rows `match_results` (migration
// 0018) stores for the `headToHead` tiebreak. R5 of
// the design notes (gap G7).

import { matchUpGovernor } from 'competition-factory';

/** A match decided on court. A walkover or a default says nothing about which of two players is better. */
const DECIDED = new Set(['COMPLETED', 'RETIRED']);

export interface ExtractedMatchResult {
  matchUpId: string;
  eventType: string;
  ageCategoryCode?: string;
  gender?: string;
  /** Source person ids, as the record carries them; the caller rewrites them to canonical. */
  winnerPersonId: string;
  loserPersonId: string;
  endDate: string;
}

/**
 * Every decided SINGLES match in the record whose two sides are both people,
 * including the singles rubbers of a team tie. Doubles is out: a doubles
 * result is between pairs, and ranks are held by people.
 *
 * The date is the match's own end date, else its scheduled date, else the
 * tournament's end date, so every row can be placed in a ranking window.
 */
export function extractMatchResults(tournamentRecord: any): ExtractedMatchResult[] {
  const result: any = (matchUpGovernor as any).allTournamentMatchUps({ tournamentRecord, inContext: true });
  const matchUps: any[] = result?.matchUps ?? [];

  const personOf = new Map<string, string>();
  for (const participant of tournamentRecord?.participants ?? []) {
    const personId = participant?.person?.personId;
    if (participant?.participantId && personId) personOf.set(participant.participantId, personId);
  }
  const eventOf = new Map<string, any>();
  for (const event of tournamentRecord?.events ?? []) {
    if (event?.eventId) eventOf.set(event.eventId, event);
  }

  const results: ExtractedMatchResult[] = [];
  for (const matchUp of matchUps) {
    if (matchUp?.matchUpType !== 'SINGLES' || !DECIDED.has(matchUp.matchUpStatus)) continue;
    if (matchUp.winningSide !== 1 && matchUp.winningSide !== 2) continue;

    const sideParticipant = (sideNumber: number) =>
      matchUp.sides?.find((side: any) => side?.sideNumber === sideNumber)?.participantId;
    const winnerPersonId = personOf.get(sideParticipant(matchUp.winningSide));
    const loserPersonId = personOf.get(sideParticipant(3 - matchUp.winningSide));
    if (!winnerPersonId || !loserPersonId || winnerPersonId === loserPersonId) continue;

    const event = eventOf.get(matchUp.eventId);
    const endDate: string | undefined = (
      matchUp.endDate ??
      matchUp.schedule?.scheduledDate ??
      tournamentRecord.endDate
    )?.slice(0, 10);
    if (!endDate) continue;

    results.push({
      matchUpId: matchUp.matchUpId,
      eventType: 'SINGLES',
      ageCategoryCode: event?.category?.ageCategoryCode ?? undefined,
      gender: event?.gender ?? undefined,
      winnerPersonId,
      loserPersonId,
      endDate,
    });
  }
  return results;
}
