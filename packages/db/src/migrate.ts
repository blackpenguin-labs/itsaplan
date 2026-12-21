// Programmatic migration runner — used on api container startup
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import {
  CORE_TABLE,
  pendingMigrations,
  pruneBackups,
  recordBackup,
  recordMigrationRun,
  writeBackup,
} from './backup';
import { migrationJournals, readJournal } from './migration-journals';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is not set — cannot run migrations.');
}

// max_lifetime off: postgres.js otherwise closes the connection after 30–60 minutes,
// which would release the migration lock below while a long pg_dump is still running.
const migrationClient = postgres(connectionString, { max: 1, max_lifetime: null });
const db = drizzle(migrationClient);

// Compose orders the api behind a healthy postgres, but a platform without that
// guarantee (Railway, plain `docker run`) starts both at once and the first
// connections are refused. Wait for the server separately so a failing migration
// still reports on the first attempt.
const ATTEMPTS = 15;
const RETRY_DELAY_MS = 2000;

for (let attempt = 1; ; attempt++) {
  try {
    await migrationClient`select 1`;
    break;
  } catch (error) {
    if (attempt === ATTEMPTS) throw error;
    console.log(`⏳ Waiting for the database (${attempt}/${ATTEMPTS})...`);
    await Bun.sleep(RETRY_DELAY_MS);
  }
}

// Several api replicas start together on every rollout. The lock lets one of them dump
// and migrate while the rest wait, and the rest then find nothing pending. It belongs
// to this session, so Postgres releases it when the connection closes, a crash included.
const MIGRATION_LOCK_KEY = 804_216_551;
const [{ locked }] = await migrationClient<{ locked: boolean }[]>`
  select pg_try_advisory_lock(${MIGRATION_LOCK_KEY}) as locked
`;
if (!locked) {
  console.log('⏳ Another instance is migrating the database, waiting for it to finish...');
  await migrationClient`select pg_advisory_lock(${MIGRATION_LOCK_KEY})`;
}

const [{ exists: hasCoreTable }] = await migrationClient<{ exists: boolean }[]>`
  select to_regclass(${`drizzle.${CORE_TABLE}`}) is not null as exists
`;
if (hasCoreTable) {
  const [legacy] = await migrationClient`
    select 1 from drizzle.${migrationClient(CORE_TABLE)} where created_at = 1797798980162 limit 1
  `;
  if (legacy) {
    throw new Error(
      'Legacy chat selection row (created_at = 1797798980162) in drizzle.__drizzle_migrations. ' +
        'Upstream migrations would be skipped. See "Repair a legacy chat selection record" in docs/dev/upstream-releases.md.',
    );
  }
}

// A dump of the database as this release found it, so an operator who has to go back
// to the previous release has something to restore. Taken before anything is applied,
// and a failure stops the startup: a migration that runs without one cannot be undone.
// The local migration commands set SKIP_PRE_MIGRATION_BACKUP=1 because BACKUP_DIR
// is mounted in the migration container.
const pending: string[] = [];
for (const { migrationsFolder, migrationsTable } of migrationJournals) {
  pending.push(
    ...(await pendingMigrations(migrationClient, readJournal(migrationsFolder), migrationsTable)),
  );
}
const skipBackup = process.env.SKIP_PRE_MIGRATION_BACKUP === '1';
let backup = null;

if (pending.length > 0 && !skipBackup) {
  console.log(`⏳ Backing up the database before ${pending.length} migration(s)...`);
  try {
    backup = await writeBackup(pending);
  } catch (error) {
    console.error(
      `❌ The backup failed, so no migration was applied: ${error instanceof Error ? error.message : String(error)}\n` +
        '   Fix the backup, or set SKIP_PRE_MIGRATION_BACKUP=1 to upgrade without one.',
    );
    throw error;
  }
  console.log(`✅ Backup written to ${backup.path} (${Math.round(backup.sizeBytes / 1024)} KB)`);
}

console.log('⏳ Running migrations...');
// Fork migrations can depend on the upstream schema.
for (const journal of migrationJournals) await migrate(db, journal);
// Save the journal tags for the upgrade report after both journals succeed.
if (pending.length > 0) await recordMigrationRun(migrationClient, pending);
if (backup) await recordBackup(migrationClient, backup);
// Keep the available backups until the upgrade succeeds.
const removed = await pruneBackups();
if (removed > 0) console.log(`🧹 Removed ${removed} backup(s) past the retention window`);
await migrationClient.end();
console.log('✅ Migrations applied');
