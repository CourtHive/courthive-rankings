// MergeSubscriber — the consumer end of the personMerged wire.
//
// The README has listed a `merge-subscriber/` module since Phase 0 and it was
// never built. `rewriteAfterMerge` exists on BOTH `PointAwardRepository` and
// `RankingEntryRepository`, has existed for months, and had zero callers — so a
// person merge in courthive-persons left this service quietly holding standings
// on an id nobody uses. This is the missing half.
//
// SHAPE COPIED FROM THE CONSUMER ALREADY IN PRODUCTION against this exact
// producer: `competition-factory-server/src/modules/account/persons/
// persons-client.service.ts`. Same `?since=<occurredAt>` resume so a reconnect
// does not replay history, same `consumeSseStream`, same exponential backoff to
// a 60s ceiling, same abort-on-shutdown. Cross-repo wires get one shape, not
// one per consumer (architectural standard A5).
//
// OBSERVABILITY (architectural standard A2). A fail-soft consumer that only
// logs per-event errors is a black box during an outage: the operator sees
// either nothing or thousands of identical lines, and never sees recovery. So:
//
//   * a failure COUNTER per class — stream failures and repair failures are
//     counted separately, because they mean different things (persons is
//     unreachable vs. our own transaction is failing);
//   * MILESTONE logging — first failure loud, then 10 / 100 / 1000, then every
//     50th, so an hours-long outage does not drown the log;
//   * a RECOVERY log on the first success after any failure, at WARN so it sits
//     at the same level as the failures it closes out;
//   * `getStatus()`, surfaced on `GET /health`, so "is rankings subscribed?"
//     is a query rather than a grep. The whole chain is silent when this
//     consumer is not connected, and a silent chain must be visible somewhere.

import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';

import { MergeRepairService } from './merge-repair.service';
import { consumeSseStream } from './sse-parser';

const DEFAULT_PERSONS_BASE_URL = 'http://localhost:3100';

/**
 * Reconnect backoff: 5s doubling to a 60s ceiling, reset on a successful
 * connect. Quiet enough that an unreachable persons stops hammering DNS and
 * the log, snappy enough to be back within a minute once it returns.
 */
const RECONNECT_INITIAL_DELAY_MS = 5000;
const RECONNECT_MAX_DELAY_MS = 60_000;

/**
 * Shared secret presented to courthive-persons as `X-Service-Token`. Read at
 * call time rather than captured in the constructor so it can be rotated
 * without restarting, and omitted when unset so this service can be deployed
 * BEFORE persons starts enforcing — which is what makes the rollout orderable
 * rather than a simultaneous restart of several services. Omitting it is not
 * fail-open on our side: persons is the thing authorizing, and it fails closed.
 *
 * Matches `PersonsClient.serviceTokenHeaders` in this repo; both read the same
 * env var, so one rotation covers the HTTP client and the stream.
 */
function serviceTokenHeaders(): Record<string, string> {
  const token = process.env.PERSONS_SERVICE_TOKEN;
  return token ? { 'X-Service-Token': token } : {};
}

/**
 * Two ways to opt out, matching `PersonsClient`:
 *   PERSONS_DISABLED=true     — explicit, recommended
 *   PERSONS_BASE_URL=disabled — for environments that have no persons yet
 * Either one leaves the rest of the service running and skips the always-on
 * reconnect loop.
 */
function personsDisabled(baseUrl: string): boolean {
  if (process.env.PERSONS_DISABLED === 'true') return true;
  return baseUrl.trim().toLowerCase() === 'disabled';
}

export interface MergeSubscriberStatus {
  baseUrl: string;
  /** False when opted out — distinct from "enabled but not connected". */
  enabled: boolean;
  connected: boolean;
  /** Resume point. A reconnect asks persons for events after this instant. */
  lastEventAt: string | null;
  /** Merges successfully repaired since boot. */
  mergesApplied: number;
  /** Consecutive stream failures; zero once connected. */
  consecutiveStreamErrors: number;
  /** Merges whose repair threw, since boot. Never resets — it is a total. */
  repairFailures: number;
}

@Injectable()
export class MergeSubscriber implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MergeSubscriber.name);
  private readonly baseUrl: string;
  private readonly controller = new AbortController();

  private connected = false;
  private lastEventAt: string | null = null;
  private mergesApplied = 0;
  private consecutiveStreamErrors = 0;
  private consecutiveRepairErrors = 0;
  private repairFailures = 0;
  private streamLoop: Promise<void> | null = null;

  constructor(private readonly repair: MergeRepairService) {
    this.baseUrl = process.env.PERSONS_BASE_URL ?? DEFAULT_PERSONS_BASE_URL;
  }

  onApplicationBootstrap(): void {
    if (personsDisabled(this.baseUrl)) {
      // WARN, not log: a deployment that has silently stopped consuming merges
      // looks exactly like one that never had any, and this is the one line
      // that tells them apart.
      this.logger.warn(
        'personMerged consumer DISABLED via PERSONS_DISABLED / PERSONS_BASE_URL=disabled — ' +
          'person merges will NOT be applied to rankings while this is set',
      );
      return;
    }
    this.streamLoop = this.runStreamLoop();
  }

  async onApplicationShutdown(): Promise<void> {
    this.controller.abort();
    if (this.streamLoop) {
      try {
        await this.streamLoop;
      } catch {
        // Aborts are expected during shutdown.
      }
    }
  }

  /**
   * The wire's status, as data. Surfaced on `GET /health` because this chain
   * fails SILENTLY: if rankings is not subscribed, merges simply never arrive
   * and every table stays plausibly consistent with itself. Nothing else in the
   * system notices (architectural standard A5).
   */
  getStatus(): MergeSubscriberStatus {
    return {
      baseUrl: this.baseUrl,
      enabled: !personsDisabled(this.baseUrl),
      connected: this.connected,
      lastEventAt: this.lastEventAt,
      mergesApplied: this.mergesApplied,
      consecutiveStreamErrors: this.consecutiveStreamErrors,
      repairFailures: this.repairFailures,
    };
  }

  /** Exposed for tests. Bootstrap wraps this in a never-ending loop. */
  async runStreamLoop(): Promise<void> {
    while (!this.controller.signal.aborted) {
      try {
        await this.openStream();
        if (this.consecutiveStreamErrors > 0) {
          this.logger.warn(`persons SSE recovered after ${this.consecutiveStreamErrors} failure(s)`);
        }
        this.consecutiveStreamErrors = 0;
      } catch (err) {
        this.connected = false;
        this.consecutiveStreamErrors += 1;
        if (this.controller.signal.aborted) return;
        this.logThrottled('SSE stream error', this.consecutiveStreamErrors, err as Error);
      }
      if (this.controller.signal.aborted) return;
      await this.sleep(this.computeBackoffMs());
    }
  }

  private async openStream(): Promise<void> {
    const url = new URL(`${this.baseUrl}/persons/events`);
    // Resume rather than replay. persons serves its `merge_events` log from
    // this point forward, so a reconnect after an outage fills the gap without
    // re-running every merge since the beginning of time.
    if (this.lastEventAt) url.searchParams.set('since', this.lastEventAt);
    const res = await fetch(url, {
      headers: { Accept: 'text/event-stream', ...serviceTokenHeaders() },
      signal: this.controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} opening SSE`);
    this.connected = true;
    // WARN so the connect confirmation sits at the same level as the failures,
    // and survives a logger config that strips 'log' — the exact gap that made
    // CFS's own recovery invisible during the Phase 4.0 outage.
    this.logger.warn(`persons SSE connected to ${url.href}`);
    await consumeSseStream(res, (event) => this.dispatchEvent(event), this.controller.signal);
  }

  /** Exposed for tests. One SSE message in, at most one repair out. */
  async dispatchEvent(event: { event: string; data: any }): Promise<void> {
    // persons emits a periodic `heartbeat` to keep the socket warm; anything
    // that is not a merge is not ours.
    if (event.event !== 'personMerged') return;

    const { eventId, survivorId, deprecatedId, occurredAt } = event.data ?? {};
    if (!survivorId || !deprecatedId) {
      this.logger.warn(`malformed personMerged event ${eventId}: missing survivorId/deprecatedId`);
      return;
    }

    try {
      await this.repair.repair({ survivorId, deprecatedId });
      this.mergesApplied += 1;
      if (this.consecutiveRepairErrors > 0) {
        this.logger.warn(
          `merge repair recovered after ${this.consecutiveRepairErrors} failure(s) — ` +
            `${this.repairFailures} merge(s) since boot were NOT applied and need replaying`,
        );
        this.consecutiveRepairErrors = 0;
      }
      // Only advance the resume point on SUCCESS. A repair that threw must be
      // replayable: moving `lastEventAt` past a failed event would make the
      // reconnect skip it, and nothing else would ever apply it. Idempotence is
      // what makes replaying safe — see MergeRepairService.repair.
      this.lastEventAt = occurredAt ?? this.lastEventAt;
    } catch (err) {
      this.repairFailures += 1;
      this.consecutiveRepairErrors += 1;
      this.logThrottled(`merge repair failed for event ${eventId}`, this.consecutiveRepairErrors, err as Error);
    }
  }

  /**
   * First failure loud, then 10 / 100 / 1000, then every 50th.
   *
   * The suppressed lines are emitted at debug rather than dropped: the count is
   * in every message, so the operator can always tell how far a burst got, and
   * a debug-level run still has the full sequence.
   */
  private logThrottled(what: string, count: number, err: Error): void {
    const isMilestone = count === 1 || count === 10 || count === 100 || count === 1000 || count % 50 === 0;
    const message = `${what} (${count}x): ${err.message}`;
    if (isMilestone) this.logger.error(message);
    else this.logger.debug(message);
  }

  private computeBackoffMs(): number {
    if (this.consecutiveStreamErrors <= 0) return RECONNECT_INITIAL_DELAY_MS;
    const exp = Math.min(this.consecutiveStreamErrors - 1, 10); // cap the shift
    return Math.min(RECONNECT_INITIAL_DELAY_MS * 2 ** exp, RECONNECT_MAX_DELAY_MS);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (this.controller.signal.aborted) {
        clearTimeout(timer);
        resolve();
        return;
      }
      this.controller.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
}
