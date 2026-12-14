import type { Migration } from '../migrations';

/**
 * VM inventory: central sources (Active Directory, Azure Arc / Azure, patch management, backup) and what each of them
 * reports about virtual machines. Observations are merged by name onto assets of type "vm".
 * Separate tables (not discovery_*): older versions simply ignore them, so rolling back stays safe.
 */
export const vmInventoryMigration: Migration = {
  id: '027_vm_inventory',
  sql: /* sql */ `
    CREATE TABLE vm_source (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name            text NOT NULL,
      kind            text NOT NULL CHECK (kind IN ('ad','azure','manageengine','rubrik','push')),
      enabled         boolean NOT NULL DEFAULT true,
      auto_create     boolean NOT NULL DEFAULT true,
      schedule_hours  integer NOT NULL DEFAULT 6 CHECK (schedule_hours BETWEEN 0 AND 720),
      config          jsonb NOT NULL DEFAULT '{}',
      secrets_enc     text,
      last_run_at     timestamptz,
      last_status     text,
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX vm_source_name_idx ON vm_source (lower(name));

    CREATE TABLE vm_run (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      source_id    uuid NOT NULL REFERENCES vm_source(id) ON DELETE CASCADE,
      trigger      text NOT NULL DEFAULT 'manual',
      status       text NOT NULL DEFAULT 'running' CHECK (status IN ('running','ok','error')),
      started_at   timestamptz NOT NULL DEFAULT now(),
      finished_at  timestamptz,
      found        integer NOT NULL DEFAULT 0,
      created      integer NOT NULL DEFAULT 0,
      linked       integer NOT NULL DEFAULT 0,
      review       integer NOT NULL DEFAULT 0,
      skipped      integer NOT NULL DEFAULT 0,
      missing      integer NOT NULL DEFAULT 0,
      warnings     text[] NOT NULL DEFAULT '{}',
      error        text
    );
    CREATE INDEX vm_run_source_idx ON vm_run (source_id, started_at DESC);

    CREATE TABLE vm_observation (
      id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      source_id        uuid NOT NULL REFERENCES vm_source(id) ON DELETE CASCADE,
      key              text NOT NULL,
      name             text NOT NULL,
      name_key         text NOT NULL,
      category         text NOT NULL CHECK (category IN ('ad','arc','azure','patch','backup','other')),
      plant_id         uuid REFERENCES plant(id) ON DELETE SET NULL,
      data             jsonb NOT NULL DEFAULT '{}',
      raw              jsonb,
      state            text NOT NULL DEFAULT 'review' CHECK (state IN ('linked','review','ignored','skipped')),
      asset_id         uuid REFERENCES asset(id) ON DELETE SET NULL,
      matched_by       text,
      review_reason    text,
      review_asset_id  uuid REFERENCES asset(id) ON DELETE SET NULL,
      first_seen       timestamptz NOT NULL DEFAULT now(),
      last_seen        timestamptz NOT NULL DEFAULT now(),
      missing_since    timestamptz,
      UNIQUE (source_id, key)
    );
    CREATE INDEX vm_observation_name_key_idx ON vm_observation (name_key);
    CREATE INDEX vm_observation_asset_idx ON vm_observation (asset_id);
    CREATE INDEX vm_observation_state_idx ON vm_observation (state);
  `,
};
