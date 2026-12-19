/**
 * PersonsClient — public types.
 *
 * Mirrors the courthive-persons HTTP contract surveyed in
 * the design notes. Only the pieces
 * rankings actually calls are typed.
 */

export interface PersonOtherId {
  /** Federation / organisation tag — e.g. 'RATINGS', 'ACME', 'FED'. */
  provider: string;
  /** External identifier within that provider's namespace. */
  externalId: string;
}

export interface ResolveRequest {
  standardFamilyName?: string;
  standardGivenName?: string;
  birthDate?: string;
  sex?: string;
  nationalityCode?: string;
  tennisId?: string;
  personOtherIds?: PersonOtherId[];
  /** Free-form tag — useful for back-traceability. */
  source?: string;
}

export type ResolveStatus = 'resolved' | 'minted' | 'candidate' | 'incomplete';

export interface ResolveCandidate {
  personId: string;
  confidence?: number;
}

export interface ResolveResponse {
  status: ResolveStatus;
  /** Set when status is 'resolved' or 'minted'. */
  personId?: string;
  /** Bumped on every merge of that row; rankings can use it to invalidate cached canonical fields. */
  personRevision?: number;
  candidates?: ResolveCandidate[];
  missingFields?: string[];
}

export interface AttachAliasRequest {
  provider: string;
  externalId: string;
  source?: string;
}

export interface AliasRow {
  aliasId: string;
  personId: string;
  provider: string;
  externalId: string;
  source?: string;
  observedAt: string;
}

export interface PersonsClientOptions {
  /** Override default base URL (otherwise read from env). */
  baseUrl?: string;
  /** Force engagement even when PERSONS_DISABLED=true. Used by the backfill script. */
  force?: boolean;
}

export interface PersonsHealth {
  reachable: boolean;
  disabled: boolean;
  error?: string;
}
