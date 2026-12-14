import type { Migration } from '../migrations';

/** Device type "Backup Appliance" (Rubrik, Data Domain / PowerProtect, Cohesity, StoreOnce …) – before only a kind of "Storage". */
export const backupApplianceMigration: Migration = {
  id: '028_backup_appliance',
  sql: /* sql */ `
    ALTER TABLE asset DROP CONSTRAINT asset_type_check;
    ALTER TABLE asset ADD CONSTRAINT asset_type_check CHECK (type IN (
      'switch','router','firewall','access_point','wlan_controller','server','storage','backup_appliance','vm','ups','pdu','ot_device','printer','camera','cabling','other'
    ));
  `,
};
