import { Module } from '@nestjs/common';

import { PersonsClient } from './persons-client.service';

// Factory provider — Nest DI can't auto-resolve the optional opts
// constructor arg (it treats `PersonsClientOptions` as a token and fails).
// The runtime client just needs env-default behavior; advanced use cases
// (the backfill script) instantiate PersonsClient directly with `{force: true}`.
@Module({
  providers: [
    {
      provide: PersonsClient,
      useFactory: () => new PersonsClient(),
    },
  ],
  exports: [PersonsClient],
})
export class PersonsClientModule {}
