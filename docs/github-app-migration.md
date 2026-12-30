# Migrate a GitHub PAT connection

A team owner can convert a GitHub personal access token (PAT) connection from the API reference at `/docs`.
Open the API reference from a signed-in browser on the API origin. The instance must allow the owner to view API docs.

## Prepare the installation

1. From an administrator workstation, create a dedicated GitHub App with its app webhook disabled.
2. Grant exactly read access to Metadata, Contents and Actions. Actions access lets Plan read workflow runs.
3. Grant read and write access to Issues, Pull requests and repository Webhooks. The migration rejects additional grants.
4. Install the app with **Only select repositories** and select exactly the repositories assigned to the migration.
5. Store the generated private key in a restricted secret store. Keep the PAT available for retained assignments and database recovery.

## Check the connection

1. In the API reference, run **List team Git provider accounts** to find the PAT connection and its `repositories[].id` values, including archived assignments.
2. Record the connection and assignment IDs, project keys, webhook IDs, sync settings and issue, comment and label records.
3. Open **Check or apply a GitHub PAT to App migration** with the team and connection IDs.
4. Supply `appId`, `installationId` and `privateKey` from the dedicated app. Keep the request body out of logs, tickets and screenshots.
5. Supply all active assignment IDs in `repositoryIds` and all excluded assignment IDs in `retainPatRepositoryIds`.
6. Set `apply` to `false` and submit. Compare the returned project keys and repository names with the approved inventory.

The operation accepts 1 to 50 active assignments and up to 50 PAT assignments.
The PAT group permits archived projects with issue sync disabled and zero issue and comment links.
With `apply: false`, Plan reads the installation repository selection and existing webhooks without writing to GitHub or the Plan database.
The check verifies the stored webhook ID, destination, active status, JSON format and event subscriptions.
The PAT group must be outside the app's selected repository scope.

## Apply the migration

Rehearse the check, apply and database recovery on an isolated Plan deployment with synthetic linked issues, comments and labels.
Restart its API, read repository data, and close and reopen a linked issue in Plan. Verify both transitions in GitHub.
Redeliver a signed GitHub webhook and confirm Plan processes the delivery ID once. Compare the assignment, webhook and dependent records with the baseline.

1. Schedule a maintenance window with the team owner and the database operator. Pause other writers and Git configuration changes.
2. Have the database operator take a PostgreSQL backup with `pg_dump --format=custom` and retain the instance encryption configuration. Verify recovery on a separate database before applying.
3. Repeat the check and compare both groups with the approved inventory.
4. Submit the same body with `apply: true`. Save the returned connection ID and any separate PAT connection ID. Clear the private key from the form.
5. Compare the saved assignments, webhooks, sync settings and dependent records with the baseline. Verify read access, issue state transitions and webhook delivery before reopening writes.

Plan updates the original connection for the active assignments and moves excluded assignments to a separate PAT connection in one transaction.
GitHub webhooks and their delivery history stay in place.

## Recover the PAT connection

A failed apply rolls back its database writes. Compare the connection and repository inventory before retrying.

Recovery after a successful apply uses the pre-migration PostgreSQL backup. Restoring a backup discards Plan changes made after that backup.
Keep other writers paused until verification completes.

1. Stop the Plan services. As the database operator, restore the backup into a separate empty database with `pg_restore --exit-on-error`.
2. Point the Plan services at the restored database with the original encryption configuration.
3. Verify that the PAT connection decrypts, both groups have their original IDs, and the sync settings and dependent records match the baseline.
4. Verify webhook delivery and reconcile any issue state changes made in GitHub during verification. Resume writes after the team owner confirms recovery.
