// QualityRankService — supplies the opponent ranks quality-win points need,
// from our own published lists. R4 of
// the design notes (gap G2).
//
// The factory computes a quality-win bonus from the opponent's rank, which it
// reads from a `SCALE.RANKING.<eventType>.<rankingScaleName>` timeItem on the
// participant INSIDE the record it is given (getQualityWinPoints). Nothing ever
// put one there, so a bonus was earned only when a submitted record happened to
// carry ranks -- and a junior policy that keeps every quality-win point in
// its own uncapped bucket left such a list short by that whole bucket.
//
// Decision D1 (2026-10-20) names the source: the NATIONAL list (body = the
// policy's organisation) for the event's age division, gender and discipline,
// as of tournament start. Here that is the newest current snapshot of that list
// dated on or before the tournament's startDate.
//
// A record that ARRIVES with ranks for the policy's scale is the input for
// that run, and is never modified (2026-10-21: "we will not and should not
// be modifying what is supplied as an input"). The federation's official list
// reaches a run that way. So a division where any participant carries such a
// rank is computed exactly as supplied, and ours fill only divisions that came
// with none. Whole divisions, not players: an official list leaves some players
// unranked on purpose, and filling those from our list would rank people the
// federation did not.
//
// The ranks are stamped onto a COPY of the record. The stored
// tournament_records row is the source as received and is never written back
// to: a rank is a property of the run (a re-ingest next month reads a newer
// snapshot), so the run records which snapshots it read instead.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { Pool } from 'pg';

import { POSTGRES_POOL } from '../../config/postgres-pool';
import { RankingSnapshotRepository } from '../../storage/RankingSnapshotRepository';
import { RankingEntryRepository } from '../../storage/RankingEntryRepository';
import { RankingListRepository } from '../../storage/RankingListRepository';

const SINGLES = 'SINGLES';

export interface StampArgs {
  tournamentRecord: any;
  policyName: string;
  policyDefinitions: Record<string, any>;
  /** Source personId -> canonical personId, from courthive-persons. Lists are keyed canonically. */
  canonicalIds: Map<string, string>;
}

export interface StampResult {
  /**
   * The records to compute awards from. One copy in the common case; one per
   * singles division (plus one for every other event) when a player is entered
   * in two divisions and needs a different rank in each. The engine reads a
   * participant's rank without regard to division, so a single copy cannot
   * carry both.
   */
  computeRecords: any[];
  /** Every snapshot a rank was read from — recorded on the run. */
  snapshotIds: string[];
  /** Participants given a rank, summed over divisions. */
  stamped: number;
  /** Singles divisions that arrived with their own ranks for the scale, left exactly as supplied. */
  supplied: number;
}

interface Division {
  key: string;
  ageCategoryCode?: string;
  gender?: string;
  events: any[];
  participantIds: Set<string>;
}

interface DivisionRanks {
  snapshotId: string;
  asOfDate: string;
  /** participantId -> rank, for the participants this division ranks. */
  ranks: Map<string, number>;
}

@Injectable()
export class QualityRankService {
  private readonly logger = new Logger(QualityRankService.name);

  constructor(
    @Inject(POSTGRES_POOL) private readonly pool: Pool,
    private readonly lists: RankingListRepository,
    private readonly snapshots: RankingSnapshotRepository,
    private readonly entries: RankingEntryRepository,
  ) {}

  async stamp(args: StampArgs): Promise<StampResult> {
    const { tournamentRecord } = args;
    const unstamped: StampResult = { computeRecords: [tournamentRecord], snapshotIds: [], stamped: 0, supplied: 0 };

    const scaleNames = qualityWinScaleNames(args.policyDefinitions);
    if (!scaleNames.length) return unstamped;

    const startDate: string | undefined = tournamentRecord?.startDate;
    if (!startDate) {
      // Without a start date there is no "as of" to read a rank at, and
      // guessing one (the end date, today) would read ranks the players did
      // not hold when they played.
      this.logger.warn(
        `tournament ${tournamentRecord?.tournamentId}: no startDate, so no quality-win ranks are stamped`,
      );
      return unstamped;
    }

    const divisions = singlesDivisions(tournamentRecord);
    const supplied = divisions.filter((division) => carriesRanks(tournamentRecord, division, scaleNames));
    if (supplied.length) {
      this.logger.log(
        `tournament ${tournamentRecord.tournamentId}: ${supplied.map(describeDivision).join(', ')} arrived with ` +
          `${scaleNames.join(', ')} ranks; computed as supplied, none of ours added`,
      );
    }
    const ranked = new Map<string, DivisionRanks>();
    for (const division of divisions) {
      if (supplied.includes(division)) continue;
      const ranks = await this.ranksFor(division, args, startDate);
      if (ranks) ranked.set(division.key, ranks);
    }
    const unlisted = divisions.filter((d) => !ranked.has(d.key) && !supplied.includes(d));
    if (!ranked.size) {
      // Normal for a federation that publishes no list for these divisions,
      // and also exactly what a gender or category spelled differently from
      // the list's looks like ('M' vs 'MALE'). Said once per tournament so
      // "why did nobody earn a quality win" has an answer in the log.
      if (unlisted.length) {
        this.logger.log(
          `tournament ${tournamentRecord.tournamentId}: no published ${args.policyName} list on or before ` +
            `${startDate} for ${unlisted.map(describeDivision).join(', ')}; no quality-win ranks stamped`,
        );
      }
      return { ...unstamped, supplied: supplied.length };
    }

    const snapshotIds = [...new Set([...ranked.values()].map((r) => r.snapshotId))];
    // A player in two divisions, at least one of them stamped by us: one copy
    // of the record cannot give them the right rank (or the right absence of
    // one, or the supplied one) in both, because the engine reads a
    // participant's rank regardless of event.
    const rankedIds = new Set(divisions.filter((d) => ranked.has(d.key)).flatMap((d) => [...d.participantIds]));
    const spanning = new Set([...participantsInSeveralDivisions(divisions)].filter((id) => rankedIds.has(id)));

    let stamped = 0;
    const stampOnto = (record: any, division: Division) => {
      const ranks = ranked.get(division.key);
      if (!ranks) return;
      stamped += stampParticipants(record, division.participantIds, ranks, scaleNames);
    };

    let computeRecords: any[];
    if (!spanning.size) {
      const copy = structuredClone(tournamentRecord);
      for (const division of divisions) stampOnto(copy, division);
      computeRecords = [copy];
    } else {
      // A player entered in (say) both B16 and B18 holds a different rank in
      // each, and the engine cannot tell the two apart on one participant. So
      // each singles division is computed from its own copy holding only its
      // events, and everything else (doubles, team) from one more copy, so
      // every event is still computed exactly once.
      computeRecords = divisions.map((division) => {
        const copy = withEvents(tournamentRecord, division.events);
        stampOnto(copy, division);
        return copy;
      });
      const rest = (tournamentRecord.events ?? []).filter((event: any) => event?.eventType !== SINGLES);
      if (rest.length) computeRecords.push(withEvents(tournamentRecord, rest));
      this.logger.log(
        `tournament ${tournamentRecord.tournamentId}: ${spanning.size} player(s) entered in more than one singles ` +
          `division, so awards are computed per division (${computeRecords.length} passes)`,
      );
    }

    this.logger.log(
      `tournament ${tournamentRecord.tournamentId}: stamped quality-win ranks on ${stamped} participant(s) ` +
        `from ${snapshotIds.length} snapshot(s) as of ${startDate}` +
        (unlisted.length ? `; no published list for ${unlisted.map(describeDivision).join(', ')}` : ''),
    );

    return { computeRecords, snapshotIds, stamped, supplied: supplied.length };
  }

  /**
   * The ranks one division's participants held on the list D1 names, or
   * undefined when that list has never been published on or before the start.
   *
   * A list not split by discipline serves a singles event too: SINGLES is
   * looked for first, then the discipline-less list. Without either there is
   * no source, and the division is left exactly as the record had it.
   */
  private async ranksFor(division: Division, args: StampArgs, startDate: string): Promise<DivisionRanks | undefined> {
    const identity = {
      policyName: args.policyName,
      bodyId: args.policyName,
      levelCode: null,
      ageCategoryCode: division.ageCategoryCode ?? null,
      gender: division.gender ?? null,
    };
    const list =
      (await this.lists.findByIdentity({ ...identity, discipline: SINGLES })) ??
      (await this.lists.findByIdentity({ ...identity, discipline: null }));
    if (!list) return undefined;

    const snapshot = await this.snapshots.findLatestOnOrBefore(this.pool, list.listId, startDate);
    if (!snapshot) return undefined;

    const byCanonical = new Map<string, string>();
    for (const participant of args.tournamentRecord.participants ?? []) {
      if (!division.participantIds.has(participant?.participantId)) continue;
      const personId: string | undefined = participant?.person?.personId;
      if (!personId) continue;
      byCanonical.set(args.canonicalIds.get(personId) ?? personId, participant.participantId);
    }

    const rankByPerson = await this.entries.ranksIn(this.pool, snapshot.snapshotId, [...byCanonical.keys()]);
    const ranks = new Map<string, number>();
    for (const [personId, rank] of rankByPerson) ranks.set(byCanonical.get(personId) as string, rank);
    return { snapshotId: snapshot.snapshotId, asOfDate: snapshot.asOfDate, ranks };
  }
}

/** The ranking scales the policy's quality-win profiles read. Empty when the policy awards no quality wins. */
export function qualityWinScaleNames(policyDefinitions: Record<string, any>): string[] {
  const profiles = policyDefinitions?.rankingPoints?.qualityWinProfiles;
  if (!Array.isArray(profiles)) return [];
  return [...new Set(profiles.map((p: any) => p?.rankingScaleName).filter(Boolean))] as string[];
}

/**
 * The record's singles events grouped by age division and gender. Doubles is
 * out of scope: a doubles draw is scored through the pair, which has no single
 * opponent rank, so the engine awards no quality wins there.
 */
export function singlesDivisions(tournamentRecord: any): Division[] {
  const divisions = new Map<string, Division>();
  for (const event of tournamentRecord?.events ?? []) {
    if (event?.eventType !== SINGLES) continue;
    const ageCategoryCode: string | undefined = event.category?.ageCategoryCode ?? undefined;
    const gender: string | undefined = event.gender ?? undefined;
    const key = `${ageCategoryCode ?? ''}|${gender ?? ''}`;
    let division = divisions.get(key);
    if (!division) {
      division = { key, ageCategoryCode, gender, events: [], participantIds: new Set() };
      divisions.set(key, division);
    }
    division.events.push(event);
    for (const entry of event.entries ?? []) {
      if (entry?.participantId) division.participantIds.add(entry.participantId);
    }
  }
  return [...divisions.values()];
}

function describeDivision(division: Division): string {
  return [division.ageCategoryCode ?? 'any age', division.gender ?? 'any gender'].join('/');
}

function participantsInSeveralDivisions(divisions: Division[]): Set<string> {
  const seen = new Set<string>();
  const spanning = new Set<string>();
  for (const division of divisions) {
    for (const id of division.participantIds) {
      if (seen.has(id)) spanning.add(id);
      seen.add(id);
    }
  }
  return spanning;
}

/** A copy of the record holding only `events`; everything else is copied whole. */
function withEvents(tournamentRecord: any, events: any[]): any {
  return structuredClone({ ...tournamentRecord, events });
}

/**
 * Give each of the division's participants the rank they hold, for every scale
 * the policy reads. Only called for a division that arrived with no rank for
 * those scales, so nothing the record supplied is touched.
 *
 * `createdAt` is set to the snapshot date, not now. The engine picks the
 * newest rank by `createdAt` among those dated before its cutoff, so a stamp
 * with a wall-clock `createdAt` would outrank an older-dated one wrongly.
 *
 * Returns how many participants were given a rank.
 */
function stampParticipants(
  record: any,
  participantIds: Set<string>,
  division: DivisionRanks,
  scaleNames: string[],
): number {
  let stamped = 0;
  for (const participant of record.participants ?? []) {
    if (!participantIds.has(participant?.participantId)) continue;
    const rank = division.ranks.get(participant.participantId);
    if (rank === undefined) continue;
    participant.timeItems = [
      ...(participant.timeItems ?? []),
      ...scaleNames.map((scaleName) => ({
        itemType: `SCALE.RANKING.${SINGLES}.${scaleName}`,
        itemValue: rank,
        itemDate: division.asOfDate,
        createdAt: division.asOfDate,
      })),
    ];
    stamped += 1;
  }
  return stamped;
}

/** Whether any of the division's participants arrived carrying a rank for one of the scales. */
function carriesRanks(tournamentRecord: any, division: Division, scaleNames: string[]): boolean {
  return (tournamentRecord.participants ?? []).some(
    (participant: any) =>
      division.participantIds.has(participant?.participantId) &&
      (participant.timeItems ?? []).some((item: any) => isRankItemFor(item, scaleNames)),
  );
}

function isRankItemFor(item: any, scaleNames: string[]): boolean {
  const parts = typeof item?.itemType === 'string' ? item.itemType.split('.') : [];
  return parts[0] === 'SCALE' && parts[1] === 'RANKING' && scaleNames.includes(parts[3]);
}
