# Take over an upstream release

Use one task per published upstream release tag. Skip prereleases and merges from upstream `main`.

## Prepare the pull request

1. Branch from `custom` and merge the release tag into that branch. Never rebase the release branch
   or force-push `custom`.
2. Keep upstream's version in conflicts unless it removes a fork change.
3. Open one PR against `custom`. List every conflict and its resolution in the PR.

## Check the PR commit

- Run `bun run typecheck`, `bun run lint`, `bun run format:check`, and `bun run test`.
- Run `bun run db:migrate:test` against an empty database and a copy of the previous fork version's
  schema. Preserve the migration history in the schema copy. Verify the fork's chat selection
  column, function, and trigger after each run. Check for duplicate migration numbers.
- Verify chat model and effort selection and the fork's build workflow.
- Build the API and web images and the runner package locally from the PR commit without pushing.
  The [custom build workflow](custom-build.md) only accepts `custom`. Use the Dockerfiles and
  runner build and pack steps from [the workflow definition](../../.github/workflows/custom-build.yml).
- List new or changed upstream workflows with their triggers and permissions in the PR.

Record which checks ran and their results in the PR. Name each check that could not run and give
the reason. Merge only after all required checks run and pass.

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
also restore the database backup.
