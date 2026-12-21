import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CORE_TABLE, type JournalEntry } from './backup';

const BUILD_TABLE = '__build_migrations';
const buildFolder =
  process.env.BUILD_MIGRATIONS_DIR ?? fileURLToPath(new URL('../drizzle-build', import.meta.url));

export const migrationJournals = [
  {
    migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
    migrationsTable: CORE_TABLE,
  },
  ...(buildFolder ? [{ migrationsFolder: buildFolder, migrationsTable: BUILD_TABLE }] : []),
];

export function readJournal(folder: string): { entries: JournalEntry[] } {
  return JSON.parse(readFileSync(`${folder}/meta/_journal.json`, 'utf8'));
}
