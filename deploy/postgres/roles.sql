-- ReceiveFlow database roles. Run as a PostgreSQL superuser, once when a
-- database is set up and again whenever a password is rotated. It is
-- idempotent: roles are created if missing, then always brought back to the
-- attributes below.
--
--   RECEIVEFLOW_OWNER_PASSWORD=... RECEIVEFLOW_APP_PASSWORD=... \
--   psql -v ON_ERROR_STOP=1 -v dbname=receiveflow -f deploy/postgres/roles.sql
--
-- Passwords come from those environment variables (psql 15 or later), so they
-- never appear on a command line. Without them, -v owner_password=... and
-- -v app_password=... are used. They are never written in this file. In
-- production the db-roles service of docker-compose.production.yml runs it.
-- Use 64 hex characters (openssl rand -hex 32), so they can go into a
-- DATABASE_URL without escaping. They are hashed with SCRAM-SHA-256 before
-- being stored.
--
--   receiveflow_owner  owns the database, the public schema and every table,
--                      sequence and type; runs `prisma migrate deploy`,
--                      grants.sql and backups. Not a superuser.
--   receiveflow_app    the API's login. Only the table rights granted by
--                      grants.sql; cannot create, alter or drop anything.
--
-- After every migration, run grants.sql as receiveflow_owner.
-- See docs/database-permissions.md.

\set ON_ERROR_STOP on

-- An unset environment variable leaves the psql variable as it was.
\getenv owner_password RECEIVEFLOW_OWNER_PASSWORD
\getenv app_password RECEIVEFLOW_APP_PASSWORD

\if :{?dbname}
\else
  \echo 'roles.sql: set -v dbname=<database name>'
  SELECT 1 / 0 AS missing_dbname;
\endif
\if :{?owner_password}
\else
  \echo 'roles.sql: set RECEIVEFLOW_OWNER_PASSWORD (or -v owner_password=...)'
  SELECT 1 / 0 AS missing_owner_password;
\endif
\if :{?app_password}
\else
  \echo 'roles.sql: set RECEIVEFLOW_APP_PASSWORD (or -v app_password=...)'
  SELECT 1 / 0 AS missing_app_password;
\endif

-- Statements below carry passwords. Keep them out of the server log, also if
-- one of them fails (log_min_error_statement would log the failing statement).
SET log_statement = 'none';
SET log_min_error_statement = 'panic';
SET password_encryption = 'scram-sha-256';

SELECT
  NOT rolsuper AS not_superuser,
  length(:'owner_password') < 32 OR length(:'app_password') < 32 AS weak_password,
  :'owner_password' = :'app_password' AS same_password
FROM pg_roles
WHERE rolname = current_user
\gset

\if :not_superuser
  \echo 'roles.sql: run this as a PostgreSQL superuser'
  SELECT 1 / 0 AS run_as_superuser;
\endif
\if :weak_password
  \echo 'roles.sql: passwords must be at least 32 characters (use openssl rand -hex 32)'
  SELECT 1 / 0 AS password_too_short;
\endif
\if :same_password
  \echo 'roles.sql: receiveflow_owner and receiveflow_app must have different passwords'
  SELECT 1 / 0 AS passwords_must_differ;
\endif

-- ---------------------------------------------------------------------------
-- Roles. Neither may create databases or roles, replicate, bypass row-level
-- security or take over another role's rights.
-- ---------------------------------------------------------------------------
SELECT 'CREATE ROLE receiveflow_owner'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'receiveflow_owner')
\gexec

SELECT 'CREATE ROLE receiveflow_app'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'receiveflow_app')
\gexec

SELECT format(
  'ALTER ROLE receiveflow_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 10 PASSWORD %L',
  :'owner_password'
)
\gexec

-- CONNECTION LIMIT keeps the API (10 pooled connections) and the management
-- commands from using up every connection, so migrations and backups can
-- always connect.
SELECT format(
  'ALTER ROLE receiveflow_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 25 PASSWORD %L',
  :'app_password'
)
\gexec

-- Neither role may act as the other, or as anything else.
SELECT format('REVOKE %I FROM %I', r.rolname, m.rolname)
FROM pg_auth_members am
JOIN pg_roles r ON r.oid = am.roleid
JOIN pg_roles m ON m.oid = am.member
WHERE m.rolname IN ('receiveflow_owner', 'receiveflow_app')
\gexec

-- ---------------------------------------------------------------------------
-- The database: owned by receiveflow_owner; nobody else may connect except
-- receiveflow_app, which may not create schemas or temporary tables.
-- ---------------------------------------------------------------------------
ALTER DATABASE :"dbname" OWNER TO receiveflow_owner;
REVOKE ALL ON DATABASE :"dbname" FROM PUBLIC;
REVOKE ALL ON DATABASE :"dbname" FROM receiveflow_app;
GRANT CONNECT ON DATABASE :"dbname" TO receiveflow_app;

\connect :"dbname"
SET log_statement = 'none';
SET log_min_error_statement = 'panic';

-- ---------------------------------------------------------------------------
-- The public schema: owned by receiveflow_owner, the only role that may create
-- objects in it. (PostgreSQL 14 and older let PUBLIC create there by default.)
-- ---------------------------------------------------------------------------
ALTER SCHEMA public OWNER TO receiveflow_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM receiveflow_app;
GRANT USAGE ON SCHEMA public TO receiveflow_app;

-- ---------------------------------------------------------------------------
-- Default privileges for everything receiveflow_owner creates from now on.
--
-- Tables: nothing for receiveflow_app or PUBLIC. A table added by a migration
-- stays unreadable by the API until grants.sql records a decision for it, and
-- grants.sql refuses to run until that decision exists.
-- Sequences: USAGE for receiveflow_app, which is only useful together with
-- INSERT on the sequence's table, so it grants nothing on its own.
-- Functions: no EXECUTE for PUBLIC. (Not limited to the schema: a per-schema
-- default can only add rights, never remove PostgreSQL's built-in ones.)
-- Types (the enums) keep PostgreSQL's default USAGE for PUBLIC, which the API
-- needs to read and write enum columns.
-- ---------------------------------------------------------------------------
ALTER DEFAULT PRIVILEGES FOR ROLE receiveflow_owner REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE receiveflow_owner REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE receiveflow_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE receiveflow_owner IN SCHEMA public GRANT USAGE ON SEQUENCES TO receiveflow_app;

\echo 'roles.sql: receiveflow_owner and receiveflow_app are set up. Next: migrations, then grants.sql.'
