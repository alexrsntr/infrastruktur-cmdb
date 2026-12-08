import type { Migration } from '../migrations';

/**
 * Licensing of an application: whether it needs a license and until when the license is valid.
 * A licensed application without a date has a perpetual license; an application without a license has no date.
 */
export const applicationLicenseMigration: Migration = {
  id: '025_application_license',
  sql: /* sql */ `
    ALTER TABLE application
      ADD COLUMN licensed boolean NOT NULL DEFAULT false,
      ADD COLUMN license_valid_until date;
    ALTER TABLE application ADD CONSTRAINT application_license_date_check CHECK (licensed OR license_valid_until IS NULL);
    CREATE INDEX application_license_valid_until_idx ON application (license_valid_until) WHERE license_valid_until IS NOT NULL;
  `,
};
