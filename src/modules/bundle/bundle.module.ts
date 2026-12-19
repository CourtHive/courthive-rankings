import { Module } from '@nestjs/common';

import { BundleController } from './bundle.controller';
import { BundleService } from './bundle.service';

// The bundle's award window comes from the ingestion run it reads (migration 0020), so it needs nothing from the
// policies module: a public read never asks which policy is in force, only what the scoring run recorded.
@Module({
  controllers: [BundleController],
  providers: [BundleService],
})
export class BundleModule {}
