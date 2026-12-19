// IngestModule — wires the orchestration service that pulls every
// piece of the pipeline together (policy resolution, factory compute,
// durable writes). Storage repositories are provided by the global
// StorageModule.

import { Module } from '@nestjs/common';

import { ComputeModule } from '../compute/compute.module';
import { IngestController } from './ingest.controller';
import { QualityRankService } from './quality-ranks.service';
import { IngestService } from './ingest.service';
import { PersonsClientModule } from '../persons-client';
import { PoliciesModule } from '../policies/policies.module';

@Module({
  imports: [PoliciesModule, ComputeModule, PersonsClientModule],
  controllers: [IngestController],
  providers: [IngestService, QualityRankService],
  exports: [IngestService],
})
export class IngestModule {}
