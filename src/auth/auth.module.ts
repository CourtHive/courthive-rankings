import { Global, Module } from '@nestjs/common';

import { loadServiceAuthConfig } from './service-auth.config';
import { SERVICE_AUTH_CONFIG } from './service-auth.tokens';

// Global so HealthController can report which auth state the process is in
// without every module re-reading the environment.
@Global()
@Module({
  providers: [{ provide: SERVICE_AUTH_CONFIG, useFactory: () => loadServiceAuthConfig() }],
  exports: [SERVICE_AUTH_CONFIG],
})
export class AuthModule {}
