import type { Migration } from '../migrations';

/**
 * VM inventory: "ignore automatically" rules (e.g. Databricks cluster nodes).
 * ignore_rule = label of the rule that ignored a finding (null: ignored by hand); ignored = findings a run ignored by rule.
 * Older versions do not read these columns, so going back stays possible.
 */
export const vmIgnoreRulesMigration: Migration = {
  id: '030_vm_ignore_rules',
  sql: /* sql */ `
    ALTER TABLE vm_observation ADD COLUMN ignore_rule text;
    ALTER TABLE vm_run ADD COLUMN ignored integer NOT NULL DEFAULT 0;
  `,
};
