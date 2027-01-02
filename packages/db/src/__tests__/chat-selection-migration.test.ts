import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { copyFile, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import postgres, { type Sql } from 'postgres';
import { readJournal } from '../migration-journals';

const source = join(import.meta.dir, '..');
const coreFolder = join(source, '../drizzle');
const buildFolder = join(source, '../drizzle-build');
const migrationTimeoutMs = 30_000;
const testTimeoutMs = migrationTimeoutMs + 5_000;
const buildJournal = readJournal(buildFolder);
const { when, tag } = buildJournal.entries.find((entry) => entry.tag.endsWith('_chat_selection'))!;
const core = readJournal(coreFolder).entries;
const v2Journal = {
  version: '7',
  dialect: 'postgresql',
  entries: core.filter((entry) => entry.when <= 1797520206967),
};
const buildThrough0255 = buildJournal.entries.filter(
  (entry) => entry.tag !== '0256_notification_query_indexes',
);

async function notificationIndex(sql: Sql) {
  const [row] = await sql<{ relation: string | null }[]>`
    SELECT to_regclass('public.notification_user_initiative_idx')::text AS relation
  `;
  return row?.relation ?? null;
}

async function shape(sql: Sql) {
  const [row] = await sql<Record<string, unknown>[]>`
    SELECT
      (SELECT array_agg(format_type(atttypid, atttypmod)) FROM pg_attribute
        WHERE attrelid = 'agent_chat_message'::regclass AND attname = 'selection'
          AND NOT attisdropped) AS columns,
      (SELECT array_agg(pg_get_constraintdef(oid)) FROM pg_constraint
        WHERE conrelid = 'agent_chat_message'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%selection%') AS checks,
      (SELECT array_agg(oid || ':' || pg_get_functiondef(oid)) FROM pg_proc
        WHERE proname = 'keep_chat_selection') AS functions,
      (SELECT array_agg(oid || ':' || tgenabled::text || ':' || pg_get_triggerdef(oid)) FROM pg_trigger
        WHERE tgrelid = 'agent_chat_message'::regclass AND tgname = 'keep_chat_selection') AS triggers
  `;
  return row!;
}

describe('chat selection migration', () => {
  let admin: Sql;
  let sql: Sql;
  let name: string;
  let url: URL;
  let scratch: string;

  beforeEach(async () => {
    url = new URL(process.env.DATABASE_URL!);
    if (!url.pathname.includes('test')) throw new Error('Expected a dedicated test database');
    name = `migration_test_${crypto.randomUUID().replaceAll('-', '')}`;
    scratch = await mkdtemp(join(import.meta.dir, '.migrations-'));
    admin = postgres(url.toString(), { max: 1 });
    await admin`create database ${admin(name)}`;
    url.pathname = name;
    sql = postgres(url.toString(), { max: 1 });
  });

  afterEach(async () => {
    await sql?.end();
    if (admin) {
      try {
        await admin`drop database if exists ${admin(name)} with (force)`;
      } finally {
        await admin.end();
      }
    }
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  function runScript(
    script: string,
    { buildDir, skipBackup = true }: { buildDir?: string; skipBackup?: boolean } = {},
  ) {
    return Bun.spawn([process.execPath, '--no-env-file', script], {
      env: {
        DATABASE_URL: url.toString(),
        PGHOST: process.env.PGHOST,
        PGPORT: process.env.PGPORT,
        PGUSER: process.env.PGUSER,
        BACKUP_DIR: scratch,
        SKIP_PRE_MIGRATION_BACKUP: skipBackup ? '1' : '0',
        BUILD_MIGRATIONS_DIR: buildDir,
      },
      stdout: 'pipe',
      stderr: 'pipe',
      signal: AbortSignal.timeout(migrationTimeoutMs),
    });
  }

  async function migrate(src = source, buildDir?: string) {
    const proc = runScript(join(src, 'migrate.ts'), { buildDir });
    const [exit, , stderr] = await Promise.all([
      proc.exited,
      proc.stdout.text(),
      proc.stderr.text(),
    ]);
    if (exit !== 0) throw new Error(stderr);
  }

  async function expectRecorded() {
    const upstream = await sql`select created_at::text from drizzle.__drizzle_migrations`;
    expect(upstream).not.toContainEqual({ created_at: String(when) });
    const build = await sql`select created_at::text from drizzle.__build_migrations`;
    expect(build).toContainEqual({ created_at: String(when) });
  }

  it(
    'migrates an empty database with the bundled journal by default',
    async () => {
      await migrate();
      for (const objects of Object.values(await shape(sql))) expect(objects).toHaveLength(1);
      const upstream =
        await sql`select created_at::text from drizzle.__drizzle_migrations order by created_at::bigint`;
      expect(upstream.map((row) => row.created_at)).toEqual(
        core.map((entry) => String(entry.when)),
      );
      await expectRecorded();
      const indexes = await sql`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'issue_watcher_user_idx',
            'notification_document_idx',
            'notification_user_initiative_idx'
          )
        ORDER BY indexname
      `;
      expect(indexes.map((row) => row.indexname)).toEqual([
        'issue_watcher_user_idx',
        'notification_document_idx',
        'notification_user_initiative_idx',
      ]);
      const buildRows =
        await sql`select created_at::text from drizzle.__build_migrations order by created_at::bigint`;
      expect(buildRows.map((row) => row.created_at)).toEqual(
        buildJournal.entries.map((entry) => String(entry.when)),
      );
    },
    testTimeoutMs,
  );

  it(
    'upgrades upstream v2.0.0, releases the waiter and applies an older upstream timestamp',
    async () => {
      const stagedSrc = join(scratch, 'src');
      const stagedCore = join(scratch, 'drizzle');
      const journalPath = join(stagedCore, 'meta/_journal.json');
      const stagedBuild = join(scratch, 'build-0255');
      await mkdir(stagedSrc);
      await mkdir(join(stagedCore, 'meta'), { recursive: true });
      await mkdir(join(stagedBuild, 'meta'), { recursive: true });
      await Promise.all([
        ...['migrate.ts', 'backup.ts', 'migration-journals.ts', 'wait-for-migrations.ts'].map(
          (file) => copyFile(join(source, file), join(stagedSrc, file)),
        ),
        ...v2Journal.entries.map(({ tag: coreTag }) =>
          symlink(join(coreFolder, `${coreTag}.sql`), join(stagedCore, `${coreTag}.sql`)),
        ),
        ...buildThrough0255.map(({ tag: buildTag }) =>
          symlink(join(buildFolder, `${buildTag}.sql`), join(stagedBuild, `${buildTag}.sql`)),
        ),
        symlink(buildFolder, join(scratch, 'drizzle-build')),
        Bun.write(journalPath, JSON.stringify(v2Journal)),
        Bun.write(
          join(stagedBuild, 'meta/_journal.json'),
          JSON.stringify({ ...buildJournal, entries: buildThrough0255 }),
        ),
      ]);
      await migrate(stagedSrc, '');
      expect((await shape(sql)).columns).toBeNull();

      const { hash } = readMigrationFiles({ migrationsFolder: buildFolder }).find(
        (migration) => migration.folderMillis === when,
      )!;
      const migration = await Bun.file(join(buildFolder, `${tag}.sql`)).text();
      await sql.unsafe(migration).simple();
      await sql`
        insert into drizzle.__drizzle_migrations (created_at, hash) values (${when}, ${hash})
      `;
      const before = await shape(sql);
      const upstreamRows = await sql`select * from drizzle.__drizzle_migrations order by id`;
      const proc = runScript(join(stagedSrc, 'migrate.ts'), { skipBackup: false });
      const [exit, stdout, stderr] = await Promise.all([
        proc.exited,
        proc.stdout.text(),
        proc.stderr.text(),
      ]);
      expect(stderr).toContain(
        'Legacy chat selection row (created_at = 1797798980162) in drizzle.__drizzle_migrations. ' +
          'Upstream migrations would be skipped. See "Repair a legacy chat selection record" in docs/dev/upstream-releases.md.',
      );
      expect(exit).toBe(1);
      expect(stdout).not.toContain('Backing up the database');
      expect(stdout).not.toContain('Running migrations');
      expect(await shape(sql)).toEqual(before);
      expect(await sql`select * from drizzle.__drizzle_migrations order by id`).toEqual(
        upstreamRows,
      );
      const [build] = await sql`select to_regclass('drizzle.__build_migrations') as relation`;
      expect(build?.relation).toBeNull();

      const deleted = await sql`
        delete from drizzle.__drizzle_migrations where created_at = ${when} and hash = ${hash}
      `;
      expect(deleted.count).toBe(1);

      const waiter = runScript(join(stagedSrc, 'wait-for-migrations.ts'), {
        buildDir: stagedBuild,
      });
      const output = waiter.stdout.getReader();
      const waiterError = waiter.stderr.text();
      try {
        const { value } = await output.read();
        if (!value) throw new Error(await waiterError);
        expect(new TextDecoder().decode(value)).toContain('Waiting for the database migrations');
        await migrate(stagedSrc, stagedBuild);
        if ((await waiter.exited) !== 0) throw new Error(await waiterError);
      } finally {
        waiter.kill();
        await waiter.exited;
        await output.cancel();
      }
      for (const objects of Object.values(await shape(sql))) expect(objects).toHaveLength(1);
      await expectRecorded();
      const stagedBuildRows =
        await sql`select created_at::text from drizzle.__build_migrations order by created_at::bigint`;
      expect(stagedBuildRows.map((row) => row.created_at)).toEqual(
        buildThrough0255.map((entry) => String(entry.when)),
      );
      expect(await notificationIndex(sql)).toBeNull();

      const upgrade = {
        idx: v2Journal.entries.length,
        version: '7',
        when: 1797591504802,
        tag: '0252_test_upgrade',
        breakpoints: true,
      };
      expect(upgrade.when).toBeLessThan(when);
      await Bun.write(
        join(stagedCore, `${upgrade.tag}.sql`),
        'create table test_upgrade (id int);',
      );
      await Bun.write(
        journalPath,
        JSON.stringify({ ...v2Journal, entries: [...v2Journal.entries, upgrade] }),
      );
      await migrate(stagedSrc, stagedBuild);
      const [upstream] = await sql`
      select to_regclass('test_upgrade')::text as relation,
        (select max(created_at)::text from drizzle.__drizzle_migrations) as latest
    `;
      expect(upstream).toEqual({ relation: 'test_upgrade', latest: String(upgrade.when) });
      await expectRecorded();

      const buildBeforeFailure =
        await sql`select created_at::text from drizzle.__build_migrations order by id`;
      const failed = runScript(join(stagedSrc, 'migrate.ts'));
      const [failedExit, , failedStderr] = await Promise.all([
        failed.exited,
        failed.stdout.text(),
        failed.stderr.text(),
      ]);
      expect(failedExit).not.toBe(0);
      expect(failedStderr).toContain('initiative_id');
      expect(
        await sql`select created_at::text from drizzle.__build_migrations order by id`,
      ).toEqual(buildBeforeFailure);
      expect(await notificationIndex(sql)).toBeNull();

      const discussions = core.find((entry) => entry.tag === '0255_discussions')!;
      await symlink(
        join(coreFolder, `${discussions.tag}.sql`),
        join(stagedCore, `${discussions.tag}.sql`),
      );
      await Bun.write(
        journalPath,
        JSON.stringify({
          ...v2Journal,
          entries: [...v2Journal.entries, upgrade, discussions],
        }),
      );
      await migrate(stagedSrc);
      expect(await notificationIndex(sql)).toBe('notification_user_initiative_idx');
      const buildRows =
        await sql`select created_at::text from drizzle.__build_migrations order by created_at::bigint`;
      expect(buildRows.map((row) => row.created_at)).toEqual(
        buildJournal.entries.map((entry) => String(entry.when)),
      );
    },
    5 * testTimeoutMs,
  );

  it(
    'rolls back only the catalog and can migrate it again',
    async () => {
      // Drizzle skips migrations older than the latest recorded timestamp.
      const catalog = buildJournal.entries.find((entry) => entry.tag === '0253_chat_catalog')!;
      const entries = buildJournal.entries.filter((entry) => entry.when <= catalog.when);
      await mkdir(join(scratch, 'meta'));
      await Bun.write(
        join(scratch, 'meta/_journal.json'),
        JSON.stringify({ ...buildJournal, entries }),
      );
      for (const entry of entries) {
        const file = `${entry.tag}.sql`;
        await symlink(join(buildFolder, file), join(scratch, file));
      }
      await migrate(source, scratch);
      const selection = await shape(sql);
      for (const objects of Object.values(selection)) expect(objects).toHaveLength(1);
      const [before] = await sql`select to_regclass('agent_chat_catalog')::text as catalog`;
      expect(before.catalog).toBe('agent_chat_catalog');
      const rollback = await Bun.file(join(buildFolder, 'rollback', `${catalog.tag}.sql`)).text();
      await sql.unsafe(rollback).simple();
      const [after] = await sql`select to_regclass('agent_chat_catalog')::text as catalog`;
      expect(after.catalog).toBeNull();
      await expectRecorded();
      expect(await shape(sql)).toEqual(selection);
      await migrate();
      const [again] = await sql`select to_regclass('agent_chat_catalog')::text as catalog`;
      expect(again).toEqual(before);
      expect(await shape(sql)).toEqual(selection);
      const applied =
        await sql`select created_at::text from drizzle.__build_migrations order by id`;
      expect(applied.map((row) => row.created_at)).toEqual(
        buildJournal.entries.map((entry) => String(entry.when)),
      );
    },
    2 * testTimeoutMs,
  );

  it(
    'records the migration and preserves existing schema objects',
    async () => {
      await migrate(source, '');
      const migration = await Bun.file(join(buildFolder, `${tag}.sql`)).text();
      await sql.unsafe(migration).simple();
      const before = await shape(sql);
      for (const objects of Object.values(before)) expect(objects).toHaveLength(1);
      await migrate();
      expect(await shape(sql)).toEqual(before);
      await expectRecorded();
    },
    2 * testTimeoutMs,
  );
});
