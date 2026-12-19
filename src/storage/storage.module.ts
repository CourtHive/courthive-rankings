// StorageModule — owns the pg Pool lifecycle and exports the repositories so
// feature modules can inject them.

import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';

import { CurrentRankingRepository } from './CurrentRankingRepository';
import { IngestionRunRepository } from './IngestionRunRepository';
import { MatchResultRepository } from './MatchResultRepository';
import { ObservedPersonRepository } from './ObservedPersonRepository';
import { PointAwardRepository } from './PointAwardRepository';
import { RankingEntryRepository } from './RankingEntryRepository';
import { RankingListRepository } from './RankingListRepository';
import { RankingSnapshotRepository } from './RankingSnapshotRepository';
import { TournamentRecordRepository } from './TournamentRecordRepository';
import { POSTGRES_POOL, createPostgresPool } from '../config/postgres-pool';

@Global()
@Module({
  providers: [
    {
      provide: POSTGRES_POOL,
      useFactory: () => createPostgresPool(),
    },
    IngestionRunRepository,
    TournamentRecordRepository,
    ObservedPersonRepository,
    PointAwardRepository,
    RankingSnapshotRepository,
    RankingEntryRepository,
    RankingListRepository,
    CurrentRankingRepository,
    MatchResultRepository,
  ],
  exports: [
    POSTGRES_POOL,
    IngestionRunRepository,
    TournamentRecordRepository,
    ObservedPersonRepository,
    PointAwardRepository,
    RankingSnapshotRepository,
    RankingEntryRepository,
    RankingListRepository,
    CurrentRankingRepository,
    MatchResultRepository,
  ],
})
export class StorageModule implements OnApplicationShutdown {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
