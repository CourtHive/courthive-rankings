import { Module } from '@nestjs/common';

import { AggregateModule } from '../aggregate/aggregate.module';
import { PoliciesModule } from '../policies/policies.module';
import { SnapshotsController } from './snapshots.controller';
import { SnapshotsService } from './snapshots.service';

@Module({
  imports: [AggregateModule, PoliciesModule],
  controllers: [SnapshotsController],
  providers: [SnapshotsService],
  exports: [SnapshotsService],
})
export class SnapshotsModule {}
