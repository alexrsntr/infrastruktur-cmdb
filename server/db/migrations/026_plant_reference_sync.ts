import type { Migration } from '../migrations';

/**
 * Notes, activities and files keep a copy of the plant of the object they belong to (for plant scoping and lists).
 * Until now nothing updated that copy when a device, building, rack or application moved to another plant: users of the
 * old plant still saw the entries, users of the new one did not, and deleting the old plant deleted them (ON DELETE CASCADE).
 *
 * Triggers now keep the copy in step on every move – whichever code path moves the object (edit form, floor plan,
 * rack mounting, import, discovery) – and the existing rows are repaired once.
 */
export const plantReferenceSyncMigration: Migration = {
  id: '026_plant_reference_sync',
  sql: /* sql */ `
    -- current plant of the object a note, activity or file belongs to
    CREATE FUNCTION cmdb_entity_plant(p_type text, p_id uuid) RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT CASE p_type
        WHEN 'plant' THEN p_id
        WHEN 'building' THEN (SELECT x.plant_id FROM building x WHERE x.id = p_id)
        WHEN 'floor' THEN (SELECT b.plant_id FROM floor x JOIN building b ON b.id = x.building_id WHERE x.id = p_id)
        WHEN 'rack' THEN (SELECT b.plant_id FROM rack x JOIN building b ON b.id = x.building_id WHERE x.id = p_id)
        WHEN 'asset' THEN (SELECT x.plant_id FROM asset x WHERE x.id = p_id)
        WHEN 'application' THEN (SELECT x.plant_id FROM application x WHERE x.id = p_id)
      END
    $$;

    -- sets the stored plant of everything attached to the given objects to their current plant
    CREATE FUNCTION cmdb_resync_plant(p_type text, p_ids uuid[]) RETURNS void LANGUAGE sql AS $$
      UPDATE note SET plant_id = cmdb_entity_plant(entity_type, entity_id)
       WHERE entity_type = p_type AND entity_id = ANY(p_ids) AND plant_id IS DISTINCT FROM cmdb_entity_plant(entity_type, entity_id);
      UPDATE activity SET plant_id = cmdb_entity_plant(entity_type, entity_id)
       WHERE entity_type = p_type AND entity_id = ANY(p_ids) AND plant_id IS DISTINCT FROM cmdb_entity_plant(entity_type, entity_id);
      UPDATE attachment SET plant_id = cmdb_entity_plant(entity_type, entity_id)
       WHERE entity_type = p_type AND entity_id = ANY(p_ids) AND plant_id IS DISTINCT FROM cmdb_entity_plant(entity_type, entity_id);
    $$;

    CREATE FUNCTION cmdb_plant_moved() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_TABLE_NAME = 'building' THEN
        PERFORM cmdb_resync_plant('building', ARRAY[NEW.id]);
        PERFORM cmdb_resync_plant('floor', ARRAY(SELECT id FROM floor WHERE building_id = NEW.id));
        PERFORM cmdb_resync_plant('rack', ARRAY(SELECT id FROM rack WHERE building_id = NEW.id));
      ELSE
        PERFORM cmdb_resync_plant(TG_TABLE_NAME, ARRAY[NEW.id]);
      END IF;
      RETURN NULL;
    END $$;

    CREATE TRIGGER asset_plant_moved AFTER UPDATE OF plant_id ON asset
      FOR EACH ROW WHEN (OLD.plant_id IS DISTINCT FROM NEW.plant_id) EXECUTE FUNCTION cmdb_plant_moved();
    CREATE TRIGGER building_plant_moved AFTER UPDATE OF plant_id ON building
      FOR EACH ROW WHEN (OLD.plant_id IS DISTINCT FROM NEW.plant_id) EXECUTE FUNCTION cmdb_plant_moved();
    CREATE TRIGGER floor_plant_moved AFTER UPDATE OF building_id ON floor
      FOR EACH ROW WHEN (OLD.building_id IS DISTINCT FROM NEW.building_id) EXECUTE FUNCTION cmdb_plant_moved();
    CREATE TRIGGER rack_plant_moved AFTER UPDATE OF building_id ON rack
      FOR EACH ROW WHEN (OLD.building_id IS DISTINCT FROM NEW.building_id) EXECUTE FUNCTION cmdb_plant_moved();
    CREATE TRIGGER application_plant_moved AFTER UPDATE OF plant_id ON application
      FOR EACH ROW WHEN (OLD.plant_id IS DISTINCT FROM NEW.plant_id) EXECUTE FUNCTION cmdb_plant_moved();

    -- one-time repair of entries that moved before this release (rows of deleted objects are left alone)
    UPDATE note SET plant_id = cmdb_entity_plant(entity_type, entity_id)
     WHERE cmdb_entity_plant(entity_type, entity_id) IS NOT NULL AND plant_id IS DISTINCT FROM cmdb_entity_plant(entity_type, entity_id);
    UPDATE activity SET plant_id = cmdb_entity_plant(entity_type, entity_id)
     WHERE cmdb_entity_plant(entity_type, entity_id) IS NOT NULL AND plant_id IS DISTINCT FROM cmdb_entity_plant(entity_type, entity_id);
    UPDATE attachment SET plant_id = cmdb_entity_plant(entity_type, entity_id)
     WHERE plant_id IS DISTINCT FROM cmdb_entity_plant(entity_type, entity_id)
       AND (cmdb_entity_plant(entity_type, entity_id) IS NOT NULL
            OR (entity_type = 'application' AND EXISTS (SELECT 1 FROM application a WHERE a.id = entity_id)));
  `,
};
