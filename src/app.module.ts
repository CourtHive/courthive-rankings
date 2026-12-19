// Root module. StorageModule is @Global so feature modules don't need
// to re-import it. Module order matches the pipeline dataflow:
// ingest → compute (factory) → aggregate → snapshots/awards.
//
// The pipeline is self-sufficient for INGEST — no runtime dependency on a
// separate identity service. Tournament records carry person.birthDate / sex /
// names, which IngestService captures into `persons_observed` on every
// ingest for the aggregator's use.
//
// It is NOT self-sufficient for identity CHANGES, and that is a different
// claim. When courthive-persons merges two people, the standings this service
// published under the deprecated id are wrong until they move, and nothing in
// the tournament records says so. MergeSubscriberModule is that wire; it
// degrades to "no merges applied" when persons is unreachable or disabled,
// and says so in the log and on /health rather than looking healthy.

import { APP_GUARD } from '@nestjs/core';
import { Module } from '@nestjs/common';

import { MergeSubscriberModule } from './modules/merge-subscriber/merge-subscriber.module';
import { AggregateModule } from './modules/aggregate/aggregate.module';
import { SnapshotsModule } from './modules/snapshots/snapshots.module';
import { PoliciesModule } from './modules/policies/policies.module';
import { ComputeModule } from './modules/compute/compute.module';
import { ServiceTokenGuard } from './auth/service-token.guard';
import { AwardsModule } from './modules/awards/awards.module';
import { BundleModule } from './modules/bundle/bundle.module';
import { HealthModule } from './modules/health/health.module';
import { IngestModule } from './modules/ingest/ingest.module';
import { StorageModule } from './storage/storage.module';
import { AuthModule } from './auth/auth.module';

@Module({
  imports: [
    AuthModule,
    StorageModule,
    PoliciesModule,
    ComputeModule,
    IngestModule,
    AggregateModule,
    SnapshotsModule,
    AwardsModule,
    BundleModule,
    // Registered BEFORE HealthModule, which imports it to report whether the
    // personMerged wire is up.
    MergeSubscriberModule,
    HealthModule,
  ],
  // Every route is guarded unless it opts out with @Public() — see auth/service-token.guard.ts.
  providers: [{ provide: APP_GUARD, useClass: ServiceTokenGuard }],
})
export class AppModule {}
