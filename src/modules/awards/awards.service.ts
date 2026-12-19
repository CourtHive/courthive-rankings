// AwardsService — per-person read API.
//
//   listAwards   — every award this person has ever been issued (the HOW).
//   listRankings — the positional ranking HISTORY: what rank, on what date, on
//                  which list, with the id of the list it appears on.
//   listCurrent  — where the person stands right now: one row per list.
//
// The last two used to be one method. `listRankings` was documented as
// "current rank in every active snapshot" and implemented as the whole history,
// so neither caller was served: a profile header had to reduce the full history
// itself, and a history view had no way to ask for a bounded slice of it.

import { Injectable } from '@nestjs/common';

import { RankingEntryRepository, PersonRankingRow } from '../../storage/RankingEntryRepository';
import { PointAwardRepository, PointAwardRow } from '../../storage/PointAwardRepository';
import { clampPage, PageEnvelope, Paged } from '../../common/pagination';

export type PersonRanking = PersonRankingRow;

@Injectable()
export class AwardsService {
  constructor(
    private readonly awards: PointAwardRepository,
    private readonly entries: RankingEntryRepository,
  ) {}

  async listAwards(personId: string): Promise<PointAwardRow[]> {
    return this.awards.findByPersonId(personId);
  }

  /**
   * The positional history, newest first, paged.
   *
   * One query. It previously ran one more query per row to attach the snapshot
   * header — see the note on `findByPersonWithSnapshots` — which is the defect
   * that made a profile panel cost hundreds of sequential round trips.
   */
  async listRankings(personId: string, page: PageEnvelope = {}): Promise<Paged<PersonRanking>> {
    const { limit, offset } = clampPage(page);
    const [data, total] = await Promise.all([
      this.entries.findByPersonWithSnapshots(personId, { limit, offset }),
      this.entries.countByPerson(personId),
    ]);
    return { data, pagination: { limit, offset, total } };
  }

  /**
   * Where the person stands now — their newest entry on each distinct list.
   *
   * Unpaged deliberately: the row count is the number of lists a person appears
   * on, which is small and bounded by the federation's list universe rather
   * than by time. History is what grows without limit, and that is the method
   * that pages.
   */
  async listCurrent(personId: string): Promise<PersonRanking[]> {
    return this.entries.findCurrentByPerson(personId);
  }
}
