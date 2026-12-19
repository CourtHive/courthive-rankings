// Pagination for the read API — one home for the caps.
//
// WHY THIS IS SHARED. Defect B4 was not one unbounded query, it was four, in
// three modules, each of which would have grown its own limit constant and its
// own clamp. A cap that lives next to the query it protects is a cap that
// disagrees with the next one someone adds. Every public read path clamps here.
//
// The caps are deliberately not configurable per request beyond `limit`: a
// caller may ask for less than the maximum, never more. `GET /rankings/*` is
// `@Public()` through the CFS proxy, so the ceiling has to be the server's
// opinion rather than the client's.

/** What a caller may ask for. */
export interface PageEnvelope {
  limit?: number;
  offset?: number;
}

/** What a paged endpoint returns: the slice, and enough to ask for the next one. */
export interface Paged<T> {
  data: T[];
  pagination: { limit: number; offset: number; total: number };
}

export interface PageLimits {
  /** Used when the caller asks for nothing. */
  default: number;
  /** The most any caller can get in one response, however they ask. */
  max: number;
}

/**
 * Entry reads. A real federation list runs to ~21k rows, so the page is sized
 * to be a useful chunk of one without ever being the whole thing.
 */
export const ENTRY_PAGE_LIMITS: PageLimits = { default: 500, max: 1000 };

/**
 * Snapshot-header reads. Headers are small but unbounded in number — one per
 * list per publication, forever.
 */
export const SNAPSHOT_PAGE_LIMITS: PageLimits = { default: 100, max: 500 };

/**
 * Coerce and clamp a caller-supplied page into something safe to hand to SQL.
 *
 * Accepts the raw query-string shape (`string | number | undefined`) because
 * that is what reaches a controller, and a `Number('abc')` NaN must land on the
 * default rather than becoming `LIMIT NaN`. Negative and zero limits are
 * rejected the same way: a `LIMIT 0` read is indistinguishable from an empty
 * list to the caller, and a negative OFFSET is a Postgres error.
 */
export function clampPage(page: PageEnvelope = {}, limits: PageLimits = ENTRY_PAGE_LIMITS): { limit: number; offset: number } {
  const requested = Number(page.limit);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), limits.max) : limits.default;

  const requestedOffset = Number(page.offset);
  const offset = Number.isFinite(requestedOffset) && requestedOffset > 0 ? Math.floor(requestedOffset) : 0;

  return { limit, offset };
}
