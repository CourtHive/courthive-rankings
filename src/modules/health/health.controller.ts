// Liveness probe. Pings Postgres so operator dashboards can detect
// when the rankings pipeline can't reach its database. A failing
// dependency is reflected in the per-service `status` field but
// doesn't 5xx the response — that's still the operator's monitoring
// surface, not the readiness gate.

import { Controller, Get, Inject, Logger } from '@nestjs/common';
import { Pool } from 'pg';

import { MergeSubscriber } from '../merge-subscriber/merge-subscriber.service';
import type { ServiceAuthConfig } from '../../auth/service-auth.config';
import { SERVICE_AUTH_CONFIG } from '../../auth/service-auth.tokens';
import { POSTGRES_POOL } from '../../config/postgres-pool';
import { Public } from '../../auth/public.decorator';
import { checkNodeFloor } from './node-floor';

@Public()
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    @Inject(POSTGRES_POOL) private readonly pool: Pool,
    private readonly merges: MergeSubscriber,
    @Inject(SERVICE_AUTH_CONFIG) private readonly serviceAuth: ServiceAuthConfig,
  ) {}

  @Get()
  async health() {
    const dbStatus = await this.pingDb();
    // The node floor is reported, not assumed. NestJS 12 is ESM-only and this
    // service is CommonJS, so it loads Nest through `require(esm)`; the floor is
    // Node 26, the ecosystem minimum. A probe that answered a bare "ok" would say the same
    // thing on a host that cannot import Nest at all, which is the failure this
    // field exists to make visible. See node-floor.ts.
    const node = checkNodeFloor();
    // The personMerged wire, reported rather than assumed. This chain is
    // silent when it breaks: an unsubscribed rankings service keeps answering
    // every read, with standings filed under ids courthive-persons has
    // deprecated, and nothing anywhere raises a flag. Architectural standard
    // A5 asks for exactly this — a queryable status for a dependency whose
    // failure makes the whole chain quiet.
    //
    // It does NOT degrade the overall status. Being unable to consume merges
    // is not being unable to serve, and a probe that 'degraded' whenever
    // persons was down would take rankings out of rotation for something it
    // can survive. `enabled: false` is a deliberate operator choice, and
    // `connected: false` with a non-zero error count is the shape to alert on.
    const personMerges = this.merges.getStatus();
    return {
      status: dbStatus === 'ok' && node.satisfied ? 'ok' : 'degraded',
      service: 'courthive-rankings',
      timestamp: new Date().toISOString(),
      dependencies: {
        postgres: dbStatus,
        personMerges,
      },
      // Which of the two auth states the write routes are in. Reported, not
      // inferred: a process started with RANKINGS_AUTH_DISABLED=true answers
      // every read identically to a guarded one.
      serviceAuth: this.serviceAuth.disabled ? 'disabled' : 'enabled',
      node,
    };
  }

  private async pingDb(): Promise<'ok' | 'down'> {
    try {
      await this.pool.query('SELECT 1');
      return 'ok';
    } catch (err: any) {
      this.logger.warn(`postgres ping failed: ${err.message ?? err}`);
      return 'down';
    }
  }
}
