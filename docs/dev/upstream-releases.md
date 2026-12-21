# Take over an upstream release

Use one task per published upstream release tag. Skip prereleases and merges from upstream `main`.

## Prepare the pull request

1. Branch from `custom` and merge the release tag into that branch. Never rebase the release branch
   or force-push `custom`.
2. Keep upstream's version in conflicts unless it removes a fork change.
   Preserve every upstream migration and its number in `packages/db/drizzle`, including `meta`.
   Resolve duplicate migration numbers and reconcile the journal order.
3. Open one PR against `custom`. List every conflict and its resolution in the PR.
   Include duplicate migration numbers and changes to the journal order.

## Check the PR commit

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
   Run the command from the PR commit against the same database.

After each case, verify the `agent_chat_message.selection` column, the `keep_chat_selection()`
function, and the `keep_chat_selection` trigger on `agent_chat_message`.

On an existing database, Drizzle applies only entries in `packages/db/drizzle/meta/_journal.json`
whose `when` is newer than the newest `created_at` in `drizzle.__drizzle_migrations`. The run can
succeed even when Drizzle skips an upstream migration older than the fork's newest applied migration.

After case B, compare the migrations one by one. A row count is not enough, because a migration that
ran twice can hide a skipped one. Every `when` in the PR commit's journal must appear as a
`created_at` in the upgraded database:

```sql
SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY created_at;
```

Extra rows are not an error, but explain them in the PR. Resolve missing values before merging.

### Build locally

Build the API and web images from the PR commit without pushing them. Run both commands from the
repository root.

```bash
docker build -f apps/api/Dockerfile .
docker build -f apps/web/Dockerfile .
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
2. Build the API and web images from the merge commit. Follow [Build from `custom`](custom-build.md)
   and confirm the run used the merge commit before taking the image digests from its summary.
3. Prepare a separate deployment change containing only the new image digest pins. Get maintainer
   approval for the change.
4. Back up the database immediately before deploying the approved change.

## Roll back

Restore the previous image digests. If a migration is incompatible with the previous version,
stop the apps before restoring the database backup. Restoring the backup discards data written
after the backup was taken.
