// SnapshotsController:
//   POST /rankings/snapshots
//   GET  /rankings/snapshots
//   GET  /rankings/snapshots/:snapshotId
//   GET  /rankings/snapshots/:snapshotId/entries/:personId
//   POST /rankings/lists/:listId/end
//
// The GET routes are reachable from the public internet through CFS's
// RankingsProxyController, so they are paged (see ../../common/pagination) and
// they set their own Cache-Control.

import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';

import { utcDay } from '../../common/calendarDate';

import { GenerateSnapshotArgs, SnapshotsService } from './snapshots.service';
import { Discipline } from '../../storage/RankingSnapshotRepository';
import { Public } from '../../auth/public.decorator';

/**
 * A snapshot whose `as_of_date` is in the past is immutable in every practical
 * sense, so it is cached for a year. The current date's list is still being
 * regenerated as results land, so it gets the short window.
 *
 * THE CAVEAT THIS USED TO CARRY IS GONE. `generate()` replaced a snapshot in
 * place on the same `snapshot_id`, so a recompute of a past date silently
 * changed the body behind a URL advertised as `immutable` for a year, and the
 * ETag over `generated_at` was the mitigation. Migration 0013 made a
 * regeneration mint a NEW snapshot_id and keep the superseded revision, so a
 * snapshot_id now addresses one body for good and the header is simply true.
 *
 * The short window on the current date survives for a different reason than it
 * was written for: it is how a client holding today's id learns that its
 * revision has been SUPERSEDED (`supersededAt` becomes non-null on the same
 * body) and that a newer one exists to discover. The ETag stays for the same
 * reason.
 */
function cacheHeadersFor(asOfDate: string, generatedAt: string): { cacheControl: string; etag: string } {
  // UTC deliberately: this only decides a cache window, and being an hour out
  // near midnight costs a short TTL rather than a wrong answer. A date a USER
  // reads would need a timezone.
  const today = utcDay(new Date());
  const isHistorical = asOfDate < today;
  return {
    cacheControl: isHistorical
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=30, stale-while-revalidate=60',
    etag: `W/"${asOfDate}-${new Date(generatedAt).getTime()}"`,
  };
}

@Controller('rankings')
export class SnapshotsController {
  constructor(private readonly service: SnapshotsService) {}

  @Post('snapshots')
  @HttpCode(HttpStatus.CREATED)
  generate(@Body() body: GenerateSnapshotArgs) {
    return this.service.generate(body);
  }

  /**
   * Retire a list (and the lists derived from it). Guarded like every write.
   * 200, not 201: nothing is created, and repeating the call keeps the first
   * ending, which is the date that is true.
   */
  @Post('lists/:listId/end')
  @HttpCode(HttpStatus.OK)
  endList(@Param('listId', ParseUUIDPipe) listId: string, @Body() body: { endedAt?: string } = {}) {
    return this.service.endList(listId, body?.endedAt);
  }

  /**
   * `listId` + `asOfDate` + `includeSuperseded=true` is also the revision
   * history of one dated list — every attempt at it, newest generation first.
   * Deliberately the same route rather than a second one: one predicate, one
   * pagination envelope, and no second copy of the filter to keep in step.
   */
  @Public()
  @Get('snapshots')
  list(
    @Query('listId') listId?: string,
    @Query('policyName') policyName?: string,
    @Query('policyVersion') policyVersion?: string,
    @Query('bodyId') bodyId?: string,
    @Query('discipline') discipline?: Discipline,
    @Query('levelCode') levelCode?: string,
    @Query('ageCategoryCode') ageCategoryCode?: string,
    @Query('gender') gender?: string,
    @Query('asOfDate') asOfDate?: string,
    @Query('includeSuperseded') includeSuperseded?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.service.list(
      {
        listId,
        policyName,
        policyVersion,
        bodyId,
        discipline,
        levelCode,
        ageCategoryCode,
        gender,
        asOfDate,
        // A query string carries text, so `?includeSuperseded=false` must not
        // read as true the way any non-empty string would.
        includeSuperseded: includeSuperseded === 'true' || includeSuperseded === '1',
      },
      { limit: limit as any, offset: offset as any },
    );
  }

  @Public()
  @Get('snapshots/:snapshotId')
  async get(
    @Param('snapshotId') snapshotId: string,
    @Res({ passthrough: true }) res: Response,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const result = await this.service.get(snapshotId, { limit: limit as any, offset: offset as any });
    const { cacheControl, etag } = cacheHeadersFor(result.snapshot.asOfDate, result.snapshot.generatedAt);
    res.setHeader('cache-control', cacheControl);
    res.setHeader('etag', etag);
    return result;
  }

  @Public()
  @Get('snapshots/:snapshotId/entries/:personId')
  async getPersonInSnapshot(
    @Param('snapshotId') snapshotId: string,
    @Param('personId') personId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.service.getPersonInSnapshot(snapshotId, personId);
    const { cacheControl, etag } = cacheHeadersFor(result.snapshot.asOfDate, result.snapshot.generatedAt);
    res.setHeader('cache-control', cacheControl);
    res.setHeader('etag', etag);
    return result;
  }
}
