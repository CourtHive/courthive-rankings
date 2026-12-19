// MergeSubscriberModule — the `personMerged` consumer the README has listed
// since Phase 0 and which had never been built.
//
// Both providers are exported: `MergeSubscriber` so HealthModule can report
// whether this wire is up (architectural standard A5 — a chain that fails
// silently must be queryable), and `MergeRepairService` so an operator tool or
// a backfill can apply a merge without a stream.
//
// The repositories come from StorageModule, which is @Global.

import { Module } from '@nestjs/common';

import { MergeSubscriber } from './merge-subscriber.service';
import { MergeRepairService } from './merge-repair.service';

@Module({
  providers: [MergeRepairService, MergeSubscriber],
  exports: [MergeRepairService, MergeSubscriber],
})
export class MergeSubscriberModule {}
