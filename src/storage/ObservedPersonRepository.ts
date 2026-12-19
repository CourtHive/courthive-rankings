// ObservedPersonRepository — owns `persons_observed`.
//
// Populated by IngestService on every ingest: each participant's
// `person.{personId,birthDate,sex,standardFamilyName,...}` is upserted
// here so the aggregator can resolve participant ages without needing
// to re-parse `tournament_records` JSON.
//
// Tournament records are the authoritative source for these fields —
// this table is a derived denormalization optimized for point-lookup
// by personId. On conflict, the newer observation wins (later
// tournaments may have corrected DOBs / name changes).

import { Inject, Injectable } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

import { POSTGRES_POOL } from '../config/postgres-pool';

export interface ObservedPersonUpsert {
  personId: string;
  birthDate?: string;
  sex?: string;
  standardFamilyName?: string;
  standardGivenName?: string;
  nationalityCode?: string;
  sourceTournamentId?: string;
}

export interface ObservedPersonRow {
  personId: string;
  birthDate: string | null;
  sex: string | null;
  standardFamilyName: string | null;
  standardGivenName: string | null;
  nationalityCode: string | null;
  lastObservedAt: Date;
  lastSourceTournamentId: string | null;
}

@Injectable()
export class ObservedPersonRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async bulkUpsert(client: PoolClient | Pool, observations: ObservedPersonUpsert[]): Promise<void> {
    if (!observations.length) return;

    const values: any[] = [];
    const tuples = observations.map((o, idx) => {
      const base = idx * 7;
      values.push(
        o.personId,
        o.birthDate ?? null,
        o.sex ?? null,
        o.standardFamilyName ?? null,
        o.standardGivenName ?? null,
        o.nationalityCode ?? null,
        o.sourceTournamentId ?? null,
      );
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, now(), $${base + 7})`;
    });

    const sql = `
      INSERT INTO persons_observed (
        person_id, birth_date, sex, standard_family_name,
        standard_given_name, nationality_code, last_observed_at,
        last_source_tournament_id
      )
      VALUES ${tuples.join(', ')}
      ON CONFLICT (person_id) DO UPDATE SET
        birth_date           = COALESCE(EXCLUDED.birth_date, persons_observed.birth_date),
        sex                  = COALESCE(EXCLUDED.sex, persons_observed.sex),
        standard_family_name = COALESCE(EXCLUDED.standard_family_name, persons_observed.standard_family_name),
        standard_given_name  = COALESCE(EXCLUDED.standard_given_name, persons_observed.standard_given_name),
        nationality_code     = COALESCE(EXCLUDED.nationality_code, persons_observed.nationality_code),
        last_observed_at     = EXCLUDED.last_observed_at,
        last_source_tournament_id = EXCLUDED.last_source_tournament_id
    `;

    await client.query(sql, values);
  }

  async findById(personId: string): Promise<ObservedPersonRow | null> {
    const result = await this.pool.query<ObservedPersonRow>(
      `SELECT
         person_id            AS "personId",
         birth_date           AS "birthDate",
         sex                  AS "sex",
         standard_family_name AS "standardFamilyName",
         standard_given_name  AS "standardGivenName",
         nationality_code     AS "nationalityCode",
         last_observed_at     AS "lastObservedAt",
         last_source_tournament_id AS "lastSourceTournamentId"
       FROM persons_observed
       WHERE person_id = $1`,
      [personId],
    );
    return result.rows[0] ?? null;
  }

  /** Bulk DOB lookup. Returns a Map from personId to birthDate string (YYYY-MM-DD). */
  async birthDatesFor(personIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!personIds.length) return out;

    const result = await this.pool.query<{ personId: string; birthDate: string | null }>(
      // `::text[]`, not `::uuid[]`. Migration 0008 loosened person_id to TEXT on
      // this table (federations mint numeric member ids), and this cast was not
      // updated with it — so every non-empty call raised
      // `operator does not exist: text = uuid` from 2026-06-03 until 2026-09-07.
      // It is reached only under a policy declaring `derivedRankings`, which is
      // why nothing noticed: that feature simply never worked.
      `SELECT person_id AS "personId", birth_date AS "birthDate"
       FROM persons_observed
       WHERE person_id = ANY($1::text[]) AND birth_date IS NOT NULL`,
      [personIds],
    );

    for (const row of result.rows) {
      if (row.birthDate) {
        // The `date` type parser hands this back as 'YYYY-MM-DD' already
        // (config/postgres-pool.ts). The previous form read UTC components off
        // a local-midnight Date and moved the day east of UTC.
        out.set(row.personId, row.birthDate);
      }
    }
    return out;
  }
}
