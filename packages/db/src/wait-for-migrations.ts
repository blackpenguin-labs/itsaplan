// Init container of the worker and bot pods in the Helm chart: exits once the database
// holds every migration of this release. The api pods' migrate init container applies
// them; this one only waits, so the dump stays with the api pods.
import postgres from 'postgres';
import { lastApplied } from './backup';
import { migrationJournals, readJournal } from './migration-journals';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is not set — cannot check migrations.');
}

const journals = migrationJournals.map(({ migrationsFolder, migrationsTable }) => ({
  migrationsTable,
  latest: Math.max(...readJournal(migrationsFolder).entries.map((entry) => entry.when)),
}));

const sql = postgres(connectionString, { max: 1 });
const RETRY_DELAY_MS = 3000;

// A refused connection and a missing drizzle table both read as "not yet".
for (;;) {
  const ready = await Promise.all(
    journals.map(async ({ migrationsTable, latest }) => {
      if (latest === -Infinity) return true;
      const applied = await lastApplied(sql, migrationsTable).catch(() => null);
      return applied !== null && Number(applied) >= latest;
    }),
  );
  if (ready.every(Boolean)) break;
  console.log('⏳ Waiting for the database migrations to be applied...');
  await Bun.sleep(RETRY_DELAY_MS);
}

await sql.end();
console.log('✅ Database is migrated');
