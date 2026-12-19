import { Module } from '@nestjs/common';

import { MergeSubscriberModule } from '../merge-subscriber/merge-subscriber.module';
import { HealthController } from './health.controller';

// Imports MergeSubscriberModule so `GET /health` can report whether the
// personMerged wire is up. That chain fails SILENTLY — an unsubscribed rankings
// service keeps serving standings that are internally consistent and quietly
// filed under ids nobody holds — so its state has to be queryable rather than
// grep-able (architectural standard A5).
@Module({
  imports: [MergeSubscriberModule],
  controllers: [HealthController],
})
export class HealthModule {}
