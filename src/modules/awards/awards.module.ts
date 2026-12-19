import { Module } from '@nestjs/common';

import { AwardsController, PersonRankingsController } from './awards.controller';
import { AwardsService } from './awards.service';

@Module({
  controllers: [AwardsController, PersonRankingsController],
  providers: [AwardsService],
  exports: [AwardsService],
})
export class AwardsModule {}
