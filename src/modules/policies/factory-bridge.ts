/**
 * CommonJS bridge to factory's policyRegistry. Mirrors the same workaround
 * used in competition-factory-server — ts-jest's resolver cache can hold a
 * stale view of `competition-factory`'s exports after factory
 * rebuilds. Routing the import through `require()` with explicit shape
 * typing sidesteps that cache.
 */

export interface PolicyRegistryShape {
  register(args: {
    policyType: string;
    name: string;
    version?: string;
    definition: Record<string, any>;
  }): void;
  lookup(args: { policyType: string; name: string; version?: string }): Record<string, any> | undefined;
  list(args?: { policyType?: string }): Array<{
    policyType: string;
    name: string;
    version?: string;
    definition: Record<string, any>;
  }>;
  clear(args?: { policyType?: string; name?: string }): void;
}

/* eslint-disable-next-line @typescript-eslint/no-require-imports */
const factory = require('competition-factory') as { policyRegistry: PolicyRegistryShape };

export const policyRegistry: PolicyRegistryShape = factory.policyRegistry;
