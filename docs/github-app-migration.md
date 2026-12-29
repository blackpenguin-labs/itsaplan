# Migrate a GitHub PAT connection

A team owner can convert a GitHub personal access token (PAT) connection from the API reference at `/docs`.
Open the API reference from a signed-in browser on the API origin. The instance must allow the owner to view API docs.
Use the operation **Check or apply a GitHub PAT to App migration**.

## Prepare the installation

1. From an administrator workstation, create a dedicated GitHub App with its app webhook disabled.
2. Grant Metadata and Contents read access. Grant Issues, Pull requests and Webhooks read and write access.
3. Grant Actions read access if the integration reads workflow runs through `GET /repos/{owner}/{repo}/actions/runs`.
4. Install the app with **Only select repositories** and select exactly the repositories assigned to the migration.
5. Store the generated private key in the team's restricted 1Password vault.
6. On the database host, have the operator take a database backup and retain the original encrypted connection row for a targeted rollback.

## Check the connection

1. In the API reference, run **List team Git provider accounts** to find the PAT connection and its `repositories[].id` values, including archived assignments.
2. Record the assignment IDs and project keys. Have the operator record webhook IDs, sync settings and issue, comment and label link IDs and counts.
3. In the API reference, enter the team and connection IDs as path parameters.
4. Supply `appId`, `installationId` and `privateKey` from the dedicated app. Keep the request body out of logs, tickets and screenshots.
5. Supply all active assignment IDs in `repositoryIds` and all excluded assignment IDs in `retainPatRepositoryIds`.
6. Set `apply` to `false` and submit. Compare the returned project keys and repository names with the approved inventory.

The operation accepts 1 to 50 active assignments and up to 50 PAT assignments.
The PAT group permits archived projects with issue sync disabled and zero issue and comment links.
With `apply: false`, Plan mints a short-lived installation token and uses it to read the repository selection and existing webhooks.
The check verifies the stored webhook ID, destination, JSON format and event subscriptions.
The PAT group must be outside the app's selected repository scope.

## Run the pilot and approve the cutover

1. On an isolated Plan deployment, run the same check and apply sequence for a dedicated pilot repository with synthetic linked issues, comments and labels.
2. Restart the API. Read repository data, then close and reopen a linked issue in Plan and verify both transitions in GitHub.
3. Redeliver one signed GitHub webhook and confirm one delivery is processed for its delivery ID.
4. Compare the connection, assignment, webhook and dependent link IDs and counts with the baseline. Record the results with credentials removed.
5. Obtain green PR CI, an independent review and a separate team owner approval for the production cutover.
6. During the cutover window, pause Git connection and repository configuration changes. Repeat the check against production and compare the reported groups with the approved inventory.
7. Submit the same body with `apply: true`. Save the returned connection ID and any separate PAT connection ID. Clear the private key from the API reference form.
8. Compare the production inventory and repeat the read, state and delivery checks on the approved repository.

The operation updates the original connection for the active assignments. In the same transaction, it moves excluded assignments to a separate PAT connection.
GitHub webhooks and their delivery history stay in place. Keep the PAT available in the vault for rollback and any retained connection.

## Roll back

A failed apply rolls back its database writes. Compare the connection and repository inventory before retrying.

After a successful apply, use a maintenance window for a targeted database rollback.

1. Pause the API and any worker that writes Git connection or repository state.
2. In one transaction, restore the original connection's credential columns, account login and App IDs from the encrypted row backup.
3. Move only the recorded excluded assignment IDs back to the original connection. Verify the separate PAT connection owns no assignments before removing that empty row.
4. Compare IDs and counts before committing. Keep issue, comment, label and webhook records in place.
5. Restart the services and verify the prior connection and delivery. Keep both credentials in the vault until the operator closes the maintenance window.

For the operations handoff, record the approved inventory, vault and backup references, pilot results, CI and review results, and rollback owner in the work item.
