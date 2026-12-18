import type { Migration } from '../migrations';

/**
 * Clusters as objects: device type "cluster" (logical, not in a rack); hosts are "member of" a cluster,
 * a cluster "uses storage", VMs "run on" it.
 */
export const clustersMigration: Migration = {
  id: '029_clusters',
  sql: /* sql */ `
    ALTER TABLE asset DROP CONSTRAINT asset_type_check;
    ALTER TABLE asset ADD CONSTRAINT asset_type_check CHECK (type IN (
      'switch','router','firewall','access_point','wlan_controller','server','cluster','storage','backup_appliance','vm','ups','pdu','ot_device','printer','camera','cabling','other'
    ));
    ALTER TABLE asset_relation DROP CONSTRAINT asset_relation_relation_check;
    ALTER TABLE asset_relation ADD CONSTRAINT asset_relation_relation_check
      CHECK (relation IN ('uplink','runs_on','connected_to','depends_on','redundant_with','powered_by','member_of','uses_storage'));
  `,
};
