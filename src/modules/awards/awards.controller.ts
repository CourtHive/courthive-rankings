// Per-person read API, mounted twice on purpose.
//
//   AwardsController        /persons/:personId/*          — internal callers
//   PersonRankingsController /rankings/person/:personId/* — publicly reachable
//
// WHY TWO MOUNTS. CFS's RankingsProxyController is the only route into this
// service from the internet, and it rewrites `/api/rankings/<tail>` to
// `/rankings/<tail>`. A controller mounted at `persons` is therefore
// unreachable — not by any decision, but because the prefix cannot express it.
// The person ranking history was fully stored, fully queryable, and could not
// be read by the public profile that is its whole purpose.
//
// Re-mounting under `rankings/` fixes that with no change to CFS routing, and
// avoids the trap in the alternative: CFS already proxies `/persons/*` to
// courthive-persons, a different service, so adding `/api/persons/*` here would
// put two services behind one word.
//
// The `persons` mount stays for in-process and internal callers.

import { Controller, Get, Param, Query } from '@nestjs/common';

import { Public } from '../../auth/public.decorator';
import { AwardsService } from './awards.service';

@Public()
@Controller('persons')
export class AwardsController {
  constructor(private readonly service: AwardsService) {}

  @Get(':personId/awards')
  listAwards(@Param('personId') personId: string) {
    return this.service.listAwards(personId);
  }

  @Get(':personId/rankings')
  listRankings(@Param('personId') personId: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    return this.service.listRankings(personId, { limit: limit as any, offset: offset as any });
  }

  @Get(':personId/rankings/current')
  listCurrent(@Param('personId') personId: string) {
    return this.service.listCurrent(personId);
  }
}

/**
 * The publicly reachable mount. Same service, same shapes.
 *
 * Routes are ordered literal-before-parameter within the controller, but note
 * that `current` cannot be captured by `:personId` here anyway — it sits in a
 * different path position. The ordering is kept explicit because the adjacent
 * failure (a static segment shadowed by a parameter) is a recurring one in this
 * ecosystem.
 */
@Public()
@Controller('rankings/person')
export class PersonRankingsController {
  constructor(private readonly service: AwardsService) {}

  /** Where this person stands now — one row per list. */
  @Get(':personId/current')
  current(@Param('personId') personId: string) {
    return this.service.listCurrent(personId);
  }

  /** Positional history — what rank, on what date, on which list. Paged. */
  @Get(':personId/history')
  history(@Param('personId') personId: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    return this.service.listRankings(personId, { limit: limit as any, offset: offset as any });
  }

  /** The award-level breakdown behind those numbers. */
  @Get(':personId/awards')
  awards(@Param('personId') personId: string) {
    return this.service.listAwards(personId);
  }
}
