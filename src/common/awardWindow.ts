// The rolling award window: the span of `point_awards.end_date` a ranking is computed over.
//
// ONE definition, and it is the factory's (`tools.rankings`, since factory 7.33.0). This service used to
// carry its own copy, and the factory's `generateRankingList` carried another that had no upper bound, so a list dated
// in the past counted results from after its date. The service's copy was right; it moved into the factory, and this
// module now re-exports it. AggregateService (the award pool a snapshot is built from) and BundleService (the bundle
// served on the public rankings page) both read it, so their bounds stay one definition with the factory's own filter:
// inclusive [asOfDate - rollingPeriodDays, asOfDate] in calendar days, 365 days when a policy declares no period.
import { tools } from 'competition-factory';

// Typed by `typeof`, not inferred from a destructure: an inferred type here names the factory's internal `rankings`
// module, which declaration emit cannot reference (TS4023 from TypeScript 7.1).
export const computeAwardWindow: typeof tools.rankings.computeAwardWindow = tools.rankings.computeAwardWindow;
export const rollingPeriodDaysFrom: typeof tools.rankings.rollingPeriodDaysFrom = tools.rankings.rollingPeriodDaysFrom;

/** a period in days, not the literal type the factory's constant carries */
export const DEFAULT_ROLLING_PERIOD_DAYS: number = tools.rankings.DEFAULT_ROLLING_PERIOD_DAYS;

export type AwardWindow = ReturnType<typeof computeAwardWindow>;
