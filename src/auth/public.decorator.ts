import { SetMetadata } from '@nestjs/common';

// Marks a route (or a whole controller) as readable without a service token.
// Opting OUT is the visible, reviewable act: the guard is global, so a route
// with no decorator is guarded by default. See service-token.guard.ts.
export const IS_PUBLIC_KEY = 'courthive-rankings:public-route';

export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
