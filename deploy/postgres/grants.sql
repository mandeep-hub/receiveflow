-- ReceiveFlow: what the API's database role, receiveflow_app, may do with each
-- table. Run as receiveflow_owner after every `prisma migrate deploy`:
--
--   psql -v ON_ERROR_STOP=1 "<receiveflow_owner connection>" -f deploy/postgres/grants.sql
--
-- It is idempotent and runs in one transaction: every right on every table is
-- first revoked, then exactly the rights listed below are granted, so a run
-- also removes anything granted by hand. Nothing changes if it fails.
--
-- It refuses to run when
--   * a table, sequence or enum in the schema is not owned by receiveflow_owner
--     (GRANT on someone else's object would only warn and grant nothing);
--   * a table exists that is not listed below: every new table needs an
--     explicit decision, even if that decision is "no access";
--   * a listed table or column no longer exists;
--   * the list breaks a fixed rule (see "Rules that never change" below).
--
-- The list is read by apps/api/test/permissionManifest.ts and must match
-- docs/database-permissions.md; tests enforce both. Keep one row per line, in
-- the form ('Table', '{TABLE RIGHTS}', '{updatable,columns}').
--
-- Table rights are SELECT, INSERT and DELETE. UPDATE is only ever granted per
-- column, listed in the third field ('{}' for none). Row locks taken with
-- SELECT ... FOR UPDATE also need UPDATE on at least one column.

\set ON_ERROR_STOP on

BEGIN;

CREATE TEMPORARY TABLE app_permissions (
  table_name     text PRIMARY KEY,
  table_rights   text[] NOT NULL,
  update_columns text[] NOT NULL
) ON COMMIT DROP;

INSERT INTO app_permissions (table_name, table_rights, update_columns) VALUES
-- permissions:begin
  ('Supplier',           '{SELECT,INSERT,DELETE}', '{name,active}'),
  ('Product',            '{SELECT,INSERT}',        '{name,active}'),
  ('PurchaseOrder',      '{SELECT,INSERT}',        '{status}'),
  ('PurchaseOrderItem',  '{SELECT,INSERT}',        '{}'),
  ('Receiving',          '{SELECT,INSERT}',        '{}'),
  ('ReceivingItem',      '{SELECT,INSERT}',        '{}'),
  ('User',               '{SELECT,INSERT}',        '{passwordHash,active,updatedAt}'),
  ('Session',            '{SELECT,INSERT,DELETE}', '{}'),
  ('PasswordResetToken', '{SELECT,INSERT,DELETE}', '{usedAt}'),
  ('_prisma_migrations', '{}',                     '{}')
-- permissions:end
;

DO $grants$
DECLARE
  app constant text := 'receiveflow_app';
  problems text[] := '{}';
  decision record;
BEGIN
  IF current_user <> 'receiveflow_owner' THEN
    RAISE EXCEPTION 'grants.sql must run as receiveflow_owner, not %', current_user;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app) THEN
    RAISE EXCEPTION 'role % does not exist; run roles.sql first', app;
  END IF;

  -- Every table, view and foreign table in the schema needs a decision.
  SELECT problems || coalesce(array_agg(format('no permission decision for %I', c.relname) ORDER BY c.relname), '{}')
    INTO problems
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND c.relname NOT IN (SELECT table_name FROM app_permissions);

  SELECT problems || coalesce(array_agg(format('listed table %I does not exist', p.table_name) ORDER BY p.table_name), '{}')
    INTO problems
  FROM app_permissions p
  WHERE to_regclass(format('public.%I', p.table_name)) IS NULL;

  SELECT problems || coalesce(array_agg(format('column %I.%I does not exist', p.table_name, col) ORDER BY p.table_name, col), '{}')
    INTO problems
  FROM app_permissions p
  CROSS JOIN LATERAL unnest(p.update_columns) AS col
  WHERE to_regclass(format('public.%I', p.table_name)) IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM pg_attribute a
      WHERE a.attrelid = to_regclass(format('public.%I', p.table_name))
        AND a.attname = col AND a.attnum > 0 AND NOT a.attisdropped
    );

  -- GRANT on an object someone else owns only warns, so check ownership first:
  -- migrations must have run as receiveflow_owner.
  SELECT problems || coalesce(array_agg(format('%I is owned by %I, not receiveflow_owner', c.relname, pg_get_userbyid(c.relowner)) ORDER BY c.relname), '{}')
    INTO problems
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    AND pg_get_userbyid(c.relowner) <> 'receiveflow_owner';

  SELECT problems || coalesce(array_agg(format('type %I is owned by %I, not receiveflow_owner', t.typname, pg_get_userbyid(t.typowner)) ORDER BY t.typname), '{}')
    INTO problems
  FROM pg_type t
  JOIN pg_namespace n ON n.oid = t.typnamespace
  WHERE n.nspname = 'public'
    AND t.typtype IN ('e', 'd')
    AND pg_get_userbyid(t.typowner) <> 'receiveflow_owner';

  -- Rules that never change, whatever the list above says.
  SELECT problems || coalesce(array_agg(format('%I: table rights may only be SELECT, INSERT and DELETE', table_name)), '{}')
    INTO problems
  FROM app_permissions
  WHERE NOT table_rights <@ '{SELECT,INSERT,DELETE}'::text[];

  SELECT problems || coalesce(array_agg(format('%I: receivings are never updated or deleted by the API', table_name)), '{}')
    INTO problems
  FROM app_permissions
  WHERE table_name IN ('Receiving', 'ReceivingItem')
    AND ('DELETE' = ANY (table_rights) OR cardinality(update_columns) > 0);

  SELECT problems || coalesce(array_agg('_prisma_migrations: the API never has access to migration history'::text), '{}')
    INTO problems
  FROM app_permissions
  WHERE table_name = '_prisma_migrations'
    AND (cardinality(table_rights) > 0 OR cardinality(update_columns) > 0);

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'grants.sql: nothing was changed:%', E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;

  -- Start from nothing (this also removes every column-level right), then
  -- grant exactly what is listed.
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, %I', app);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, %I', app);
  EXECUTE 'REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC';

  FOR decision IN SELECT * FROM app_permissions ORDER BY table_name LOOP
    IF cardinality(decision.table_rights) > 0 THEN
      EXECUTE format('GRANT %s ON TABLE %I TO %I',
        array_to_string(decision.table_rights, ', '), decision.table_name, app);
    END IF;

    IF cardinality(decision.update_columns) > 0 THEN
      EXECUTE format('GRANT UPDATE (%s) ON TABLE %I TO %I',
        (SELECT string_agg(quote_ident(col), ', ') FROM unnest(decision.update_columns) AS col),
        decision.table_name, app);
    END IF;
  END LOOP;

  -- Generating ids. Matches the default privileges set by roles.sql. USAGE
  -- only allows nextval(); without INSERT on the table it grants nothing.
  EXECUTE format('GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO %I', app);

  RAISE NOTICE 'grants.sql: permissions applied for % tables', (SELECT count(*) FROM app_permissions);
END
$grants$;

COMMIT;
