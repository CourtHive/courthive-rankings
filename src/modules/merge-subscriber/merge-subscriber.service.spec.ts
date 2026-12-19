// MergeSubscriber — the transport half. The repair itself is covered against a
// real Postgres in `src/tests/integration/personMerge.integration.spec.ts`;
// what is asserted here is everything that decides WHETHER a repair runs, runs
// twice, or is silently skipped.
//
// The observability assertions are not decoration. Architectural standard A2
// exists because a `personMerged` consumer whose fan-out silently no-oped
// produced ZERO log lines during the Phase 4.0 outage, and its own try/catch
// never fired. A counter, a milestone and a recovery line are the three things
// that were missing, so all three are asserted here rather than trusted.

import { Logger } from '@nestjs/common';

import { MergeSubscriber } from './merge-subscriber.service';

function makeSubscriber(repairImpl?: () => Promise<any>) {
  const repair = { repair: vi.fn(repairImpl ?? (async () => ({ awardsRewritten: 1 }))) } as any;
  const subscriber = new MergeSubscriber(repair);
  return { subscriber, repair };
}

function mergedEvent(overrides: Record<string, any> = {}) {
  return {
    event: 'personMerged',
    data: {
      eventId: 'evt-1',
      survivorId: 'person-survivor',
      deprecatedId: 'person-deprecated',
      occurredAt: '2026-09-07T12:00:00.000Z',
      ...overrides,
    },
  };
}

describe('MergeSubscriber.dispatchEvent', () => {
  const originalBaseUrl = process.env.PERSONS_BASE_URL;
  const originalDisabled = process.env.PERSONS_DISABLED;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalBaseUrl === undefined) delete process.env.PERSONS_BASE_URL;
    else process.env.PERSONS_BASE_URL = originalBaseUrl;
    if (originalDisabled === undefined) delete process.env.PERSONS_DISABLED;
    else process.env.PERSONS_DISABLED = originalDisabled;
  });

  it('repairs on personMerged and advances the resume point', async () => {
    const { subscriber, repair } = makeSubscriber();

    await subscriber.dispatchEvent(mergedEvent());

    expect(repair.repair).toHaveBeenCalledWith({
      survivorId: 'person-survivor',
      deprecatedId: 'person-deprecated',
    });
    expect(subscriber.getStatus()).toMatchObject({
      mergesApplied: 1,
      repairFailures: 0,
      lastEventAt: '2026-09-07T12:00:00.000Z',
    });
  });

  it('ignores the heartbeat persons emits to keep the socket warm, SILENTLY', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { subscriber, repair } = makeSubscriber();

    await subscriber.dispatchEvent({ event: 'heartbeat', data: { at: '2026-09-07T12:00:00.000Z' } });

    expect(repair.repair).not.toHaveBeenCalled();
    // Silence is the assertion that matters. A heartbeat carries no ids, so
    // without the event-type filter it falls through to the malformed-event
    // branch and WARNs — every 25 seconds, forever, on a healthy connection.
    // "repair was not called" is true either way and would not catch it.
    expect(warn).not.toHaveBeenCalled();
    // Nor may it move the resume point: persons does not replay heartbeats, so
    // treating one as the last event seen would skip real merges on reconnect.
    expect(subscriber.getStatus().lastEventAt).toBeNull();
  });

  it('warns and skips an event missing either id rather than calling repair with undefined', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { subscriber, repair } = makeSubscriber();

    await subscriber.dispatchEvent(mergedEvent({ survivorId: undefined }));
    await subscriber.dispatchEvent(mergedEvent({ deprecatedId: undefined }));
    await subscriber.dispatchEvent({ event: 'personMerged', data: undefined });

    expect(repair.repair).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(subscriber.getStatus()).toMatchObject({ mergesApplied: 0, repairFailures: 0 });
  });

  it('does NOT advance the resume point when the repair fails, so the event can be replayed', async () => {
    // This is the whole reason `lastEventAt` is assigned after the await and
    // not before it. Moving it past a failed event makes the reconnect ask
    // persons for everything AFTER it, and nothing ever applies that merge.
    const { subscriber } = makeSubscriber(async () => {
      throw new Error('deadlock detected');
    });

    await subscriber.dispatchEvent(mergedEvent());

    expect(subscriber.getStatus()).toMatchObject({
      lastEventAt: null,
      repairFailures: 1,
      mergesApplied: 0,
    });
  });

  it('counts repair failures, logs at milestones, and stays quiet in between (A2)', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const debug = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    const { subscriber } = makeSubscriber(async () => {
      throw new Error('persons is unhappy');
    });

    for (let i = 0; i < 12; i += 1) await subscriber.dispatchEvent(mergedEvent());

    // 1st and 10th are loud; the other ten are not.
    expect(error).toHaveBeenCalledTimes(2);
    expect(error.mock.calls[0][0]).toMatch(/\(1x\)/);
    expect(error.mock.calls[1][0]).toMatch(/\(10x\)/);
    expect(debug).toHaveBeenCalledTimes(10);
    // Suppressed, not dropped — the count is in every message, so a debug-level
    // run still has the whole sequence.
    expect(debug.mock.calls[0][0]).toMatch(/\(2x\)/);

    expect(subscriber.getStatus().repairFailures).toBe(12);
  });

  it('emits a RECOVERY line on the first success after failures, and says what was lost (A2)', async () => {
    // Without this, an operator watching the log sees the failures and never
    // sees them stop — which is exactly the gap A2 was written from.
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

    let failing = true;
    const { subscriber } = makeSubscriber(async () => {
      if (failing) throw new Error('transient');
      return { awardsRewritten: 0 };
    });

    await subscriber.dispatchEvent(mergedEvent());
    await subscriber.dispatchEvent(mergedEvent());
    failing = false;
    await subscriber.dispatchEvent(mergedEvent());

    const recovery = warn.mock.calls.map((call) => String(call[0])).find((line) => /recovered/.test(line));
    expect(recovery).toMatch(/recovered after 2 failure\(s\)/);
    // The total is what the operator has to act on: those merges were never
    // applied and no reconnect replays them on its own.
    expect(recovery).toMatch(/2 merge\(s\) since boot were NOT applied/);
    expect(subscriber.getStatus()).toMatchObject({ mergesApplied: 1, repairFailures: 2 });
  });
});

describe('MergeSubscriber — the wire is queryable and its opt-out is loud (A5)', () => {
  const originalBaseUrl = process.env.PERSONS_BASE_URL;
  const originalDisabled = process.env.PERSONS_DISABLED;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalBaseUrl === undefined) delete process.env.PERSONS_BASE_URL;
    else process.env.PERSONS_BASE_URL = originalBaseUrl;
    if (originalDisabled === undefined) delete process.env.PERSONS_DISABLED;
    else process.env.PERSONS_DISABLED = originalDisabled;
  });

  it('reports the whole wire state, so "is rankings subscribed?" is a query not a grep', async () => {
    process.env.PERSONS_BASE_URL = 'http://persons.test';
    delete process.env.PERSONS_DISABLED;
    const { subscriber } = makeSubscriber();

    expect(subscriber.getStatus()).toEqual({
      baseUrl: 'http://persons.test',
      enabled: true,
      connected: false,
      lastEventAt: null,
      mergesApplied: 0,
      consecutiveStreamErrors: 0,
      repairFailures: 0,
    });
  });

  it('does not start the loop when disabled, and WARNs that merges are not being applied', () => {
    process.env.PERSONS_DISABLED = 'true';
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { subscriber } = makeSubscriber();
    const loop = vi.spyOn(subscriber, 'runStreamLoop');

    subscriber.onApplicationBootstrap();

    expect(loop).not.toHaveBeenCalled();
    // WARN, not log: a deployment that has quietly stopped consuming merges is
    // indistinguishable from one that never had any, and this line is the only
    // thing that tells them apart.
    expect(String(warn.mock.calls[0][0])).toMatch(/person merges will NOT be applied/i);
    expect(subscriber.getStatus().enabled).toBe(false);
  });

  it('treats PERSONS_BASE_URL=disabled as the opt-out too', () => {
    delete process.env.PERSONS_DISABLED;
    process.env.PERSONS_BASE_URL = 'disabled';
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { subscriber } = makeSubscriber();

    expect(subscriber.getStatus().enabled).toBe(false);
  });
});

describe('MergeSubscriber.openStream', () => {
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = process.env.PERSONS_BASE_URL;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    if (originalBaseUrl === undefined) delete process.env.PERSONS_BASE_URL;
    else process.env.PERSONS_BASE_URL = originalBaseUrl;
  });

  /** An SSE body carrying the given raw blocks, then closing. */
  function sseResponse(blocks: string[]): Response {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        for (const block of blocks) controller.enqueue(encoder.encode(block));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }

  it('parses a merge off the wire and repairs it', async () => {
    process.env.PERSONS_BASE_URL = 'http://persons.test';
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { subscriber, repair } = makeSubscriber();
    globalThis.fetch = vi.fn(async () =>
      sseResponse([
        'event: heartbeat\ndata: {"at":"2026-09-07T11:59:00.000Z"}\n\n',
        'event: personMerged\ndata: {"eventId":"e1","survivorId":"s1","deprecatedId":"d1","occurredAt":"2026-09-07T12:00:00.000Z"}\n\n',
      ]),
    ) as any;

    await (subscriber as any).openStream();

    expect(repair.repair).toHaveBeenCalledWith({ survivorId: 's1', deprecatedId: 'd1' });
    expect(subscriber.getStatus()).toMatchObject({ connected: true, mergesApplied: 1 });
  });

  it('resumes with ?since=<last occurredAt> so a reconnect does not replay history', async () => {
    process.env.PERSONS_BASE_URL = 'http://persons.test';
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { subscriber } = makeSubscriber();
    const urls: string[] = [];
    globalThis.fetch = vi.fn(async (url: any) => {
      urls.push(String(url));
      return sseResponse([
        'event: personMerged\ndata: {"eventId":"e1","survivorId":"s1","deprecatedId":"d1","occurredAt":"2026-09-07T12:00:00.000Z"}\n\n',
      ]);
    }) as any;

    // First connect: nothing seen yet, so no `since` — asking for everything is
    // correct exactly once.
    await (subscriber as any).openStream();
    // Reconnect: resume from the last event actually applied.
    await (subscriber as any).openStream();

    expect(urls[0]).toBe('http://persons.test/persons/events');
    expect(urls[1]).toBe('http://persons.test/persons/events?since=2026-09-07T12%3A00%3A00.000Z');
  });

  it('throws on a non-OK response so the caller counts it and backs off', async () => {
    process.env.PERSONS_BASE_URL = 'http://persons.test';
    const { subscriber } = makeSubscriber();
    globalThis.fetch = vi.fn(async () => new Response('nope', { status: 503 })) as any;

    await expect((subscriber as any).openStream()).rejects.toThrow(/HTTP 503/);
    expect(subscriber.getStatus().connected).toBe(false);
  });
});

describe('MergeSubscriber.runStreamLoop', () => {
  // The reconnect loop, the backoff and the STREAM recovery line — none of
  // which `openStream` or `dispatchEvent` reach on their own. A2 asks for a
  // recovery signal on the transport as well as on the repair, and the two are
  // separate code paths with separate counters.
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = process.env.PERSONS_BASE_URL;

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    if (originalBaseUrl === undefined) delete process.env.PERSONS_BASE_URL;
    else process.env.PERSONS_BASE_URL = originalBaseUrl;
  });

  /** A response whose body closes immediately, so `openStream` returns. */
  function emptyStream(): Response {
    const body = new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
    return new Response(body, { status: 200 });
  }

  it('retries after a failure and emits a RECOVERY line when the stream comes back (A2)', async () => {
    process.env.PERSONS_BASE_URL = 'http://persons.test';
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    const { subscriber } = makeSubscriber();

    let attempt = 0;
    globalThis.fetch = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('ECONNREFUSED');
      return emptyStream();
    }) as any;

    subscriber.onApplicationBootstrap();
    // Past the 5s first backoff, so the second attempt runs.
    await vi.advanceTimersByTimeAsync(6000);
    await subscriber.onApplicationShutdown();

    expect(attempt).toBeGreaterThanOrEqual(2);
    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => /SSE recovered after 1 failure\(s\)/.test(line))).toBe(true);
    // The counter resets on recovery, which is what makes the NEXT outage's
    // "1x" line loud again rather than lost in a throttle window.
    expect(subscriber.getStatus().consecutiveStreamErrors).toBe(0);
  });

  it('stops on shutdown instead of reconnecting forever', async () => {
    process.env.PERSONS_BASE_URL = 'http://persons.test';
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    const { subscriber } = makeSubscriber();
    globalThis.fetch = vi.fn(async () => {
      throw new Error('still down');
    }) as any;

    subscriber.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(20_000);
    await subscriber.onApplicationShutdown();
    const attemptsAtShutdown = (globalThis.fetch as any).mock.calls.length;

    // The abort has to interrupt a pending sleep, not merely stop the next
    // iteration — a 60s backoff would otherwise hold shutdown open for a minute.
    await vi.advanceTimersByTimeAsync(300_000);
    expect((globalThis.fetch as any).mock.calls.length).toBe(attemptsAtShutdown);
  });

  it('backs off exponentially to a 60s ceiling', async () => {
    const { subscriber } = makeSubscriber();
    const backoffAfter = (failures: number) => {
      (subscriber as any).consecutiveStreamErrors = failures;
      return (subscriber as any).computeBackoffMs();
    };

    expect(backoffAfter(0)).toBe(5000);
    expect(backoffAfter(1)).toBe(5000);
    expect(backoffAfter(2)).toBe(10_000);
    expect(backoffAfter(4)).toBe(40_000);
    // Capped, and capped at the VALUE not just at the shift: an uncapped
    // 2**n on a multi-day outage overflows into an effectively permanent
    // sleep, and the service never reconnects at all.
    expect(backoffAfter(5)).toBe(60_000);
    expect(backoffAfter(500)).toBe(60_000);
  });
});
