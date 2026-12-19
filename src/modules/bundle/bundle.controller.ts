/**
 * BundleController — read-shaped rankings endpoints served to
 * courthive-public and TMX via the CFS proxy (`GET /api/rankings/*`).
 *
 * - `GET /rankings/bundle?provider=ABBR` returns the ranking bundle scoped
 *   to one provider (organisation abbreviation). Omitting `provider` spans
 *   all providers — a transitional fallback for legacy no-param callers.
 * - `GET /rankings/providers` lists the providers that currently have
 *   rankings, powering the public landing page and TMX's icon gate.
 * - `GET /rankings/ingested?provider=ABBR` lists the tournamentIds with a
 *   current ingestion run for one provider — CFS diffs this against a
 *   provider's calendar to find never-ingested ("unprocessed") tournaments.
 */

import { Controller, Get, Query } from '@nestjs/common';

import { Public } from '../../auth/public.decorator';
import { BundleService } from './bundle.service';

@Public()
@Controller('rankings')
export class BundleController {
  constructor(private readonly bundle: BundleService) {}

  @Get('bundle')
  async getBundle(@Query('provider') provider?: string) {
    return this.bundle.build(provider?.trim() || undefined);
  }

  @Get('providers')
  async getProviders() {
    return this.bundle.listProviders();
  }

  @Get('ingested')
  async getIngested(@Query('provider') provider?: string) {
    const scope = provider?.trim() || undefined;
    return { provider: scope, tournamentIds: await this.bundle.listIngestedTournamentIds(scope) };
  }
}
