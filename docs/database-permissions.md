# Database roles and permissions

ReceiveFlow's PostgreSQL database is used by two roles. Neither is a superuser.

| Role | Used by | May |
|---|---|---|
| `receiveflow_owner` | `prisma migrate deploy`, `grants.sql`, backups | Own and change the schema: the database, the `public` schema and every table, sequence and enum |
| `receiveflow_app` | The API and its management commands (`create-admin`, `manage-users`, `recover-admin-password`) | Only the table rights below; nothing else |

The PostgreSQL superuser (`postgres` in the official image) is used only to run
`roles.sql` and in emergencies. The API never connects as it.

Files:

- [`deploy/postgres/roles.sql`](../deploy/postgres/roles.sql): creates both
  roles, sets ownership and default privileges. Run as the superuser.
- [`deploy/postgres/grants.sql`](../deploy/postgres/grants.sql): the
  permission list, applied exactly. Run as `receiveflow_owner` after every
  migration.

## Table rights for `receiveflow_app`

The list in `grants.sql` is the source of truth; this table must match it, and
`apps/api/test/unit/permissions.test.ts` fails when it doesn't. UPDATE is never
granted on a whole table, only on the columns listed.

<!-- permissions:begin -->
| Table | Table rights | UPDATE columns | Why |
|---|---|---|---|
| `Supplier` | SELECT, INSERT, DELETE | name, active | Admins create, rename, deactivate and delete suppliers. The code can't be changed. |
| `Product` | SELECT, INSERT | name, active | Admins create, rename and deactivate products ("delete" only deactivates). |
| `PurchaseOrder` | SELECT, INSERT | status | Created manually or by import; only the status changes. The status column also covers the row lock taken while a receiving is saved (`SELECT ... FOR UPDATE`). |
| `PurchaseOrderItem` | SELECT, INSERT | — | Created with their purchase order; never changed. |
| `Receiving` | SELECT, INSERT | — | A saved receiving is a record: never changed or deleted by the API. |
| `ReceivingItem` | SELECT, INSERT | — | Saved with their receiving; never changed or deleted. |
| `User` | SELECT, INSERT | passwordHash, active, updatedAt | Users are created, reset, deactivated and reactivated. Email and role can't be changed; users are never deleted. |
| `Session` | SELECT, INSERT, DELETE | — | Logins create sessions; logout, expiry, resets and deactivation delete them. |
| `PasswordResetToken` | SELECT, INSERT, DELETE | usedAt | Reset links are created, marked used and cleaned up. |
| `_prisma_migrations` | — | — | Migration history: no access. |
<!-- permissions:end -->

Rules `grants.sql` enforces whatever the list says:

- `Receiving` and `ReceivingItem` never get DELETE or UPDATE.
- `_prisma_migrations` never gets any right.
- Table rights are only ever SELECT, INSERT and DELETE: no table-wide UPDATE,
  no TRUNCATE, REFERENCES or TRIGGER.
- Every table, sequence and enum must be owned by `receiveflow_owner`.

Rows deleted by the database itself (`ON DELETE CASCADE`, for example a user's
sessions) need no right for the API: PostgreSQL runs those as the table owner.

## Sequences

Every table's `id` comes from a sequence (`Supplier_id_seq` and so on).
`receiveflow_app` has USAGE on each, which allows `nextval()` when it inserts a
row. It has no SELECT or UPDATE on them, so it can't reset them with
`setval()`. USAGE on a sequence is useless without INSERT on its table.

## Everything else

| Object | `receiveflow_app` | `PUBLIC` |
|---|---|---|
| The database | CONNECT only (no CREATE, no TEMPORARY) | Nothing |
| The `public` schema | USAGE only (no CREATE) | Nothing |
| Enum types | USAGE, through PostgreSQL's default for `PUBLIC` | USAGE (needed to read and write enum columns) |
| Functions | None exist; EXECUTE is revoked from `PUBLIC` by default | Nothing |
| Other roles | Member of none, so it can't `SET ROLE` | — |

`receiveflow_app` is limited to 25 connections and `receiveflow_owner` to 10,
so the API can never use up the connections migrations and backups need.

## Default privileges

`roles.sql` sets these for everything `receiveflow_owner` creates later:

- **Tables:** nothing for `receiveflow_app` or `PUBLIC`.
- **Sequences:** USAGE for `receiveflow_app`.
- **Functions:** no EXECUTE for `PUBLIC`.

A table added by a migration is therefore unreadable by the API until it is
given rights, and `grants.sql` refuses to run until the table has a row in its
list, so the decision can't be skipped or forgotten.

## Adding a table or column

1. Write the migration as usual. Migrations never mention roles or grants, so
   development databases keep working unchanged.
2. Add a row for the new table to the list in `grants.sql`, with the fewest
   rights the code needs (`'{}'` for none). For a new column the API updates,
   add it to the table's UPDATE columns.
3. Update the table above. `yarn --cwd apps/api test:unit` checks that both
   agree with `prisma/schema.prisma` and with the operations in the code.
4. Run the database tests with `TEST_APP_DATABASE_URL` set (see below). They
   run the whole app as `receiveflow_app`, so a missing right fails a test.
5. In production: back up, `prisma migrate deploy` as `receiveflow_owner`,
   then `grants.sql`.

## Testing with the app role

The database tests normally run the app and the test fixtures with one login,
`TEST_DATABASE_URL`. Set `TEST_APP_DATABASE_URL` as well and the app under
test uses that login instead, while fixtures keep using `TEST_DATABASE_URL`
to create and remove their records:

```sh
TEST_DATABASE_URL=postgresql://receiveflow_owner:...@localhost:5432/receiveflow_test
TEST_APP_DATABASE_URL=postgresql://receiveflow_app:...@localhost:5432/receiveflow_test
```

The guard (`apps/api/test/guard.ts`) applies every check to both URLs (local
or allowed host, `receiveflow_test` only, no host/port/database overrides),
and also requires the same host and port and a different user.
`TEST_REQUIRE_APP_ROLE=1` makes it refuse to run without the second URL, so
CI can't silently fall back to one login. `apps/api/test/permissions.test.ts`
then checks the roles, ownership and every right against this document, and
that the forbidden operations fail.

To prepare `receiveflow_test` for this: run `roles.sql` with
`-v dbname=receiveflow_test`, apply the migrations as `receiveflow_owner`,
then run `grants.sql`.
