# Build from `custom`

Enable GitHub Actions before starting a build. GitHub requires the workflow file on the
repository's default branch for [manual dispatch](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch).

1. In GitHub Actions, open **Custom build**.
2. Select **Run workflow**, choose `custom`, and start the run. The workflow builds the branch tip recorded at dispatch.
3. Open the run's **Summary**. Find the API, web and worker image references tagged with the full commit SHA. Use the `image@sha256:…` references to pin the images.
4. Download `itsaplan-runner-<commit>-<attempt>` from **Artifacts** for the latest attempt in which the runner job ran. `SOURCE_COMMIT` records the source commit, and `SHA256SUMS` records the tarball checksum.
5. The runner tarball and `SHA256SUMS` are also attached to a pre-release that does not expire and needs no sign-in to download. Its tag is `custom-runner-v<runner version>-<commit>`, and each file is at `https://github.com/<owner>/<repo>/releases/download/<tag>/<file>`. A second run for the same commit never overwrites assets. It uploads only missing files, publishes a draft left by a failed run once both files exist, and fails if an existing file differs.
6. In the downloaded directory, run `sha256sum -c SHA256SUMS` before installing the tarball. The runner version ends in `-custom-<commit>`.

## Upstream workflows in the fork

Enabled workflows can run on the following events, subject to the fork's Actions policies.
GitHub [disables schedules by default in public forks](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows).

| Workflow       | Triggers                                                                       | Effect in the fork                                                                                           |
| -------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| CI             | `push` to `main`, `pull_request` opened, synchronized, or reopened             | Runs for PRs targeting `custom` and for pushes to `main`.                                                   |
| CLA            | `issue_comment` created, `pull_request_target` opened, synchronized, or closed | Can run on new comments and PR activity targeting `custom`. The signature step filters comments.            |
| CodeQL         | `push` to `main`, `pull_request` targeting `main`, Monday 03:00 UTC            | Runs for `main` events. If enabled, the schedule runs on the default branch.                                 |
| Model prices   | `workflow_dispatch`, Monday 04:00 UTC                                          | Runs manually or on the default branch if the schedule is enabled. Opening its PR requires a separate token. |
| PR title       | `pull_request` opened, edited, synchronized, or reopened                       | Runs for PRs targeting `custom`.                                                                            |
| Publish chart  | `workflow_dispatch`, `workflow_call`                                           | Runs manually with a release tag or when Release calls it with a tag.                                        |
| Publish images | `workflow_dispatch`, `workflow_call`                                           | Runs manually with a release tag or when Release calls it with a tag.                                        |
| Release        | `push` to `main`                                                               | Runs on pushes to `main`, including upstream syncs that GitHub emits as push events.                         |
