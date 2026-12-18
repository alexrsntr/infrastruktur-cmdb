import type { Migration } from '../migrations';

/**
 * VM inventory: Checkmk as a source (kind "checkmk") and monitoring as a category of findings.
 * Going back to an older version: delete the Checkmk source first – older versions do not know its findings.
 */
export const vmCheckmkMigration: Migration = {
  id: '031_vm_checkmk',
  sql: /* sql */ `
    ALTER TABLE vm_source DROP CONSTRAINT vm_source_kind_check;
    ALTER TABLE vm_source ADD CONSTRAINT vm_source_kind_check CHECK (kind IN ('ad','azure','manageengine','rubrik','checkmk','push'));
    ALTER TABLE vm_observation DROP CONSTRAINT vm_observation_category_check;
    ALTER TABLE vm_observation ADD CONSTRAINT vm_observation_category_check CHECK (category IN ('ad','arc','azure','patch','backup','monitoring','other'));
  `,
};
