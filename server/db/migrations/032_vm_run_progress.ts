import type { Migration } from '../migrations';

/**
 * VM inventory runs: progress text, heartbeat (a run without heartbeat for a few minutes is dead – e.g. after a restart)
 * and "cancel requested". Older versions ignore these columns.
 */
export const vmRunProgressMigration: Migration = {
  id: '032_vm_run_progress',
  sql: /* sql */ `
    ALTER TABLE vm_run ADD COLUMN progress text;
    ALTER TABLE vm_run ADD COLUMN heartbeat_at timestamptz;
    ALTER TABLE vm_run ADD COLUMN cancel_requested boolean NOT NULL DEFAULT false;
  `,
};
