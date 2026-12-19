// IngestController — three endpoints:
//   POST   /tournaments/ingest                      — body is a CODES Tournament; returns ingestionRunId
//   POST   /tournaments/:tournamentId/reprocess     — admin re-run against latest stored record
//   GET    /tournaments/:tournamentId/runs          — list active + superseded runs

import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';

import { Public } from '../../auth/public.decorator';
import { IngestService } from './ingest.service';

interface IngestBody {
  tournamentRecord: any;
  source?: 'filesystem' | 'cfs-event' | 'manual';
  sourceRef?: string;
}

@Controller('tournaments')
export class IngestController {
  constructor(private readonly service: IngestService) {}

  @Post('ingest')
  @HttpCode(HttpStatus.ACCEPTED)
  ingest(@Body() body: IngestBody) {
    return this.service.ingest({
      tournamentRecord: body.tournamentRecord,
      source: body.source ?? 'manual',
      sourceRef: body.sourceRef,
    });
  }

  @Post(':tournamentId/reprocess')
  @HttpCode(HttpStatus.ACCEPTED)
  reprocess(@Param('tournamentId') tournamentId: string) {
    return this.service.reprocess(tournamentId);
  }

  @Public()
  @Get(':tournamentId/runs')
  async listRuns(@Param('tournamentId') tournamentId: string, @Query('includeSuperseded') _includeSuperseded?: string) {
    const runs = await this.service.listRuns(tournamentId);
    return { runs };
  }
}
