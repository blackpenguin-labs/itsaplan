import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Sql } from 'postgres';

export const CORE_TABLE = '__drizzle_migrations';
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

export interface JournalEntry {
  when: number;
  tag: string;
}

export function readJournal(folder: string): { entries: JournalEntry[] } {
  return JSON.parse(readFileSync(`${folder}/meta/_journal.json`, 'utf8'));
}

export async function lastApplied(sql: Sql, table: string): Promise<string | null> {
  const [found] = await sql<{ exists: boolean }[]>`
    select to_regclass(${`drizzle.${table}`}) is not null as exists
  `;
  if (!found?.exists) return null;
  const [applied] = await sql<{ last: string | null }[]>`
    select max(created_at)::text as last from drizzle.${sql(table)}
  `;
  return applied?.last ?? null;
}
