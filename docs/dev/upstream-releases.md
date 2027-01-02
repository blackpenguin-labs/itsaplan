# Take over an upstream release

Use one task per published upstream release tag. Skip prereleases and merges from upstream `main`.

## Prepare the pull request

1. Branch from `custom` and merge the release tag into that branch. Never rebase the release branch
   or force-push `custom`.
2. Keep upstream's version in conflicts unless it removes a fork change.
   Preserve every upstream migration and its number in `packages/db/drizzle`, including `meta`.
3. Open one PR against `custom`. List every conflict and its resolution in the PR.

## Add a fork migration

Fork migrations use `packages/db/drizzle-build` and `drizzle.__build_migrations`. The migrator
applies that journal after the upstream journal. `BUILD_MIGRATIONS_DIR` selects a replacement
journal. An empty value disables the build journal.

1. Write the SQL in `packages/db/drizzle-build`. `bun run db:generate` targets upstream's
   `packages/db/drizzle`.
2. Append an entry to `packages/db/drizzle-build/meta/_journal.json`. Increment `idx` and use
   a `when` in Unix milliseconds greater than the last build entry. Set `tag` to the SQL filename
   without `.sql`.
3. Run `bun run db:migrate:test` and check that the build table records the entry.

## Check the PR commit

- From the repository root, regenerate `apps/api/openapi.json` with
  `bun --filter=api run openapi:export`.
  The export uses `http://localhost:3000` and normalizes schemas to OpenAPI 3.1 before request
  handling, while `/docs/json` serves the running API's Swagger document with configured URLs.
- Run `bun run typecheck`, `bun run lint`, `bun run format:check`, and `bun run test`.
- Verify chat model and effort selection and the fork's build workflow.
  The [custom build workflow](custom-build.md) only accepts `custom`.
- List new or changed upstream workflows with their triggers and permissions in the PR.

Record which checks ran and their results in the PR. Name each check that could not run and give
the reason. Merge only after all required checks run and pass.

### Check migrations

Create two empty test databases. Run `bun run db:migrate:test` from the root of the checkout
specified for each step. Set `DATABASE_URL` in that checkout's `.env.test` to the URL of the
database for the step. A `DATABASE_URL` passed from the shell takes precedence over `.env.test`.

1. **Case A (new database).** Run the command from the PR commit against the first empty database.
2. **Case B (upgrade).** Run the command from a checkout of `custom` before the merge against the
   second empty database. This creates the previous schema and its migration records without a dump.
   If the upstream table has a legacy chat selection record, follow the
   [repair procedure](#repair-a-legacy-chat-selection-record).
   Run the command from the PR commit against the same database.

After each case, verify the `agent_chat_message.selection` column, the `keep_chat_selection()`
function, and the `keep_chat_selection` trigger on `agent_chat_message`. For fork migration
`0253_chat_catalog`, verify the `agent_chat_catalog` table has the `catalog` and `expires_at`
columns and that its `agent_id` primary key references `ai_agent(id)` with `ON DELETE CASCADE`.

For fork migration `0256_notification_query_indexes`, verify `issue_watcher_user_idx`,
`notification_document_idx` and `notification_user_initiative_idx` exist. Migration `0256` requires
`notification.initiative_id` from upstream `0255_discussions`, and the migrator applies the upstream
journal before the fork journal. A failed `0256` leaves no `0256` row in `drizzle.__build_migrations`.

Migration `0256` builds its indexes with plain `CREATE INDEX`, which holds a `SHARE` lock on
`issue_watcher` and `notification` until the transaction commits: reads proceed and writes wait.
Each index needs disk space for its entries, WAL, and temporary sort files when the sort exceeds
`maintenance_work_mem`. A database owner can pre-create the three indexes before the migration
runs with `CREATE INDEX CONCURRENTLY`, using the definitions in the migration file. `0256` keeps
existing indexes and records its journal row.

To roll back `0256`, run `packages/db/drizzle-build/rollback/0256_notification_query_indexes.sql` as
the table owner. It drops the three indexes and deletes the `1798848000000` row from
`drizzle.__build_migrations`; `DROP INDEX` holds an `ACCESS EXCLUSIVE` lock on each table for the
drop. The API runs without these indexes.

After both cases, match each journal entry's `when` to a `created_at` in its table.

| Journal | Table |
| --- | --- |
| `packages/db/drizzle/meta/_journal.json` | `drizzle.__drizzle_migrations` |
| `packages/db/drizzle-build/meta/_journal.json` | `drizzle.__build_migrations` |

```sql
SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY created_at;
SELECT created_at, hash FROM drizzle.__build_migrations ORDER BY created_at;
```

Explain extra rows in the PR. Resolve missing values before merging.

#### Repair a legacy chat selection record

The migrator stops when `drizzle.__drizzle_migrations` contains the legacy `0252_chat_selection`
row. Drizzle would skip upstream entries with timestamps older than that row.

1. Stop the apps and take a database backup.
2. Verify that the row with `created_at = 1797798980162` has the hash in step 4. Drizzle computes
   the SHA-256 of `packages/db/drizzle-build/0252_chat_selection.sql`.
3. If the upstream table has a later upstream timestamp than any missing entry, restore a backup
   from before the first skipped upgrade. A restore loses all data written since that backup.
   The maintainer decides whether to restore. Before continuing, compare the restored
   `drizzle.__drizzle_migrations` table with the upstream journal for missing entries.
4. If the fork row is present, run the following SQL and verify that PostgreSQL reports `DELETE 1`.
   Keep the chat selection column, function and trigger. Check that the newest remaining upstream
   row precedes every missing upstream entry.

   ```sql
   DELETE FROM drizzle.__drizzle_migrations
   WHERE created_at = 1797798980162
     AND hash = '78cca5e25f935e51cbec3b374e939003169fb3c3e753763b586a94431487e419';
   ```

5. Run the migration step from the fixed image. Verify both journals against their tables before
   restarting the apps.

### Build locally

Build the API, web and worker images from the PR commit without pushing them. Run all three commands from the
repository root.

```bash
docker build -f apps/api/Dockerfile .
docker build -f apps/web/Dockerfile .
docker build -f apps/worker/Dockerfile .
```

Build and pack the runner from the same commit. Set `pack_dir` to the absolute path of an existing
empty directory.

```bash
bun --filter='@itsaplan/runner' run build
bun --cwd=packages/runner pm pack --ignore-scripts --destination "$pack_dir"
```

## Merge and deploy

1. Land the PR with a merge commit. Upstream release takeovers are the sole exception to the
   [squash rule](../../AGENTS.md#commits). The merge commit preserves upstream history so Git can
   use that history when merging the next release tag.
2. Build the API, web and worker images from the merge commit. Follow [Build from `custom`](custom-build.md)
   and confirm the run used the merge commit before taking the image digests from its summary.
3. Prepare a separate deployment change containing only the new image digest pins. Get maintainer
   approval for the change.
4. Before the first deployment of an image with the separate fork journal, check the deployed database.
   If the query returns a row, follow the [legacy record repair](#repair-a-legacy-chat-selection-record).

   ```sql
   SELECT created_at, hash FROM drizzle.__drizzle_migrations WHERE created_at = 1797798980162;
   ```

5. Back up the database immediately before deploying the approved change.

## Roll back

Restore the previous image digests. If a migration is incompatible with the previous version,
stop the apps before restoring the database backup. Restoring the backup discards data written
after the backup was taken.

For the chat selection journal change, the previous fork image can use the chat selection schema.
If its migration step runs with an upstream timestamp below `1797798980162`, it reruns the
idempotent SQL and records it in the upstream table. If the rollback writes that row, the next
upgrade stops with `Upstream migrations would be skipped.` Follow the
[legacy record repair](#repair-a-legacy-chat-selection-record) before upgrading again.
