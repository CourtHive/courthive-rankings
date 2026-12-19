// `GET /health` — and specifically the personMerged wire it now reports.
//
// Architectural standard A5 asks for a queryable status wherever one wire's
// failure makes the whole chain silent. This is that case: an unsubscribed
// rankings service answers every read normally, with standings filed under ids
// courthive-persons has deprecated, and nothing raises a flag. The probe is the
// only place that state is visible without grepping logs.

import { HealthController } from './health.controller';

function makeController(opts: { dbUp?: boolean; merges?: Record<string, unknown>; authDisabled?: boolean } = {}) {
  const pool = {
    query: vi.fn(async () => {
      if (opts.dbUp === false) throw new Error('connection refused');
      return { rows: [{ '?column?': 1 }] };
    }),
  } as any;
  // Mirrors MergeSubscriber.getStatus per architectural standard A1 — the
  // double returns the whole shape, not the two fields this spec reads.
  const merges = {
    getStatus: vi.fn(() => ({
      baseUrl: 'http://persons.test',
      enabled: true,
      connected: true,
      lastEventAt: '2026-09-07T12:00:00.000Z',
      mergesApplied: 3,
      consecutiveStreamErrors: 0,
      repairFailures: 0,
      ...opts.merges,
    })),
  } as any;
  const serviceAuth = { token: opts.authDisabled ? '' : 'test-token', disabled: opts.authDisabled ?? false };
  return { controller: new HealthController(pool, merges, serviceAuth), merges };
}

describe('HealthController', () => {
  it('reports the personMerged wire alongside postgres', async () => {
    const { controller } = makeController();

    const body = await controller.health();

    expect(body.dependencies.postgres).toBe('ok');
    expect(body.dependencies.personMerges).toMatchObject({
      enabled: true,
      connected: true,
      mergesApplied: 3,
      lastEventAt: '2026-09-07T12:00:00.000Z',
    });
  });

  it('stays "ok" when the merge wire is down — it cannot consume, but it can serve', async () => {
    // A probe that degraded whenever courthive-persons was unreachable would
    // take rankings out of rotation for something it survives. `connected:
    // false` with a non-zero error count is the shape to alert on; the overall
    // status is about whether this service can answer.
    const { controller } = makeController({ merges: { connected: false, consecutiveStreamErrors: 12 } });

    const body = await controller.health();

    expect(body.status).toBe('ok');
    expect(body.dependencies.personMerges).toMatchObject({ connected: false, consecutiveStreamErrors: 12 });
  });

  it('still degrades on the things that stop it serving', async () => {
    const { controller } = makeController({ dbUp: false });

    const body = await controller.health();

    expect(body.status).toBe('degraded');
    expect(body.dependencies.postgres).toBe('down');
  });

  it('reports which auth state the write routes are in', async () => {
    // A process started with RANKINGS_AUTH_DISABLED=true answers every read
    // exactly as a guarded one does, so the probe is where the difference shows.
    expect((await makeController().controller.health()).serviceAuth).toBe('enabled');
    expect((await makeController({ authDisabled: true }).controller.health()).serviceAuth).toBe('disabled');
  });

  it('never reports the token itself', async () => {
    const body = await makeController().controller.health();

    expect(JSON.stringify(body)).not.toContain('test-token');
  });
});
