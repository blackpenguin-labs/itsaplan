// Synthetic notification-query benchmark. Run from packages/db with:
// bun run --filter='@repo/db' bench:notification-queries
// Requires DATABASE_URL from .env.test; it creates and drops its own temporary test database.
import { join } from 'node:path';
import postgres, { type Sql } from 'postgres';

const root = join(import.meta.dir, '../../..');
const sourceUserId = 'bench-user-0';
const targetWorkspaceId = 1;
const listLimit = 30;
const clientsCount = 8;
const requestsPerClient = 8;
const datasets = {
  workspaces: 6,
  projectsPerWorkspace: 4,
  issuesPerProject: 50,
  commentsPerIssue: 3,
  pagesPerProject: 10,
  initiativesPerWorkspace: 5,
  extraWatchers: 3,
};

const baseUrl = process.env.DATABASE_URL;
if (!baseUrl) throw new Error('DATABASE_URL is not set');
const parsed = new URL(baseUrl);
if (!parsed.pathname.includes('test')) throw new Error('Expected a dedicated test database');
const databaseName = `notification_bench_${crypto.randomUUID().replaceAll('-', '')}_test`;
const admin = postgres(baseUrl, { max: 1, onnotice: () => {} });
const tempUrl = new URL(baseUrl);
tempUrl.pathname = databaseName;

function followedSql() {
  return `
    SELECT 'issue' AS kind, i.id AS id, max(a.created_at) AS last_at
    FROM issue_watcher w
    JOIN issue i ON i.id = w.issue_id
    JOIN project p ON p.id = i.project_id
    JOIN issue_activity a ON a.issue_id = i.id AND a.kind = 'comment'
    WHERE w.user_id = $1
      AND w.subscribed = true
      AND p.team_id IN (SELECT t.id FROM team t WHERE t.workspace_id = $2)
    GROUP BY i.id
    UNION ALL
    SELECT 'document' AS kind, d.id AS id, max(dc.created_at) AS last_at
    FROM document_watcher w
    JOIN project_document d ON d.id = w.document_id
    JOIN document_comment dc ON dc.document_id = d.id
    WHERE w.user_id = $1
      AND w.subscribed = true
      AND d.workspace_id = $2
      AND d.archived_at IS NULL
    GROUP BY d.id
    UNION ALL
    SELECT 'initiative' AS kind, init.id AS id, max(a.created_at) AS last_at
    FROM initiative_watcher w
    JOIN initiative init ON init.id = w.initiative_id
    JOIN issue_activity a ON a.initiative_id = init.id AND a.kind = 'comment'
    WHERE w.user_id = $1
      AND w.subscribed = true
      AND init.workspace_id = $2
    GROUP BY init.id
  `;
}

function hasUnreadSql() {
  return `EXISTS (
    SELECT 1 FROM notification n
    WHERE n.user_id = $1
      AND n.read_at IS NULL
      AND n.type IN ('commented', 'mentioned')
      AND (
        n.document_comment_id IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM issue_activity ia
          WHERE ia.id = n.source_activity_id AND ia.kind = 'comment'
        )
      )
      AND CASE d.kind
        WHEN 'issue' THEN n.issue_id = d.id
        WHEN 'document' THEN n.document_id = d.id
        ELSE n.initiative_id = d.id
      END
  )`;
}

function unreadTargetsSql(workspaceFilter: boolean) {
  return `
    SELECT DISTINCT
      CASE
        WHEN n.issue_id IS NOT NULL THEN 'issue'
        WHEN n.document_id IS NOT NULL THEN 'document'
        ELSE 'initiative'
      END AS kind,
      coalesce(n.issue_id, n.document_id, n.initiative_id) AS id
    FROM (
      SELECT notification.issue_id, notification.document_id, notification.initiative_id
      FROM notification
      LEFT JOIN LATERAL (
        SELECT 1 AS comment FROM issue_activity
        WHERE issue_activity.id = notification.source_activity_id
          AND issue_activity.kind = 'comment'
        LIMIT 1
      ) comment_activity ON true
      WHERE notification.user_id = $1
        ${workspaceFilter ? 'AND notification.workspace_id = $2' : ''}
        AND notification.read_at IS NULL
        AND notification.type IN ('commented', 'mentioned')
        AND (notification.document_comment_id IS NOT NULL OR comment_activity.comment IS NOT NULL)
    ) n
    WHERE n.issue_id IS NOT NULL OR n.document_id IS NOT NULL OR n.initiative_id IS NOT NULL
  `;
}

const baseline = {
  listSql: `
    SELECT kind, id, unread, last_at::text AS "lastAt"
    FROM (
      SELECT d.kind, d.id, d.last_at, (${hasUnreadSql()})::int AS unread
      FROM (${followedSql()}) d
    ) l
    ORDER BY unread DESC, last_at DESC, kind DESC, id DESC
    LIMIT $3
  `,
  countSql: `
    SELECT count(*)::int AS unread
    FROM (${followedSql()}) d
    WHERE ${hasUnreadSql()}
  `,
};

const candidateUnfiltered = {
  listSql: `
    SELECT kind, id, unread, last_at::text AS "lastAt"
    FROM (
      SELECT d.kind, d.id, d.last_at,
        CASE WHEN u.id IS NULL THEN 0 ELSE 1 END AS unread
      FROM (${followedSql()}) d
      LEFT JOIN (${unreadTargetsSql(false)}) u
        ON u.kind = d.kind AND u.id = d.id
    ) l
    ORDER BY unread DESC, last_at DESC, kind DESC, id DESC
    LIMIT $3
  `,
  countSql: `
    SELECT count(*)::int AS unread
    FROM (${followedSql()}) d
    INNER JOIN (${unreadTargetsSql(false)}) u
      ON u.kind = d.kind AND u.id = d.id
  `,
};

const candidate = {
  listSql: `
    SELECT kind, id, unread, last_at::text AS "lastAt"
    FROM (
      SELECT d.kind, d.id, d.last_at,
        CASE WHEN u.id IS NULL THEN 0 ELSE 1 END AS unread
      FROM (${followedSql()}) d
      LEFT JOIN (${unreadTargetsSql(true)}) u
        ON u.kind = d.kind AND u.id = d.id
    ) l
    ORDER BY unread DESC, last_at DESC, kind DESC, id DESC
    LIMIT $3
  `,
  countSql: `
    SELECT count(*)::int AS unread
    FROM (${followedSql()}) d
    INNER JOIN (${unreadTargetsSql(true)}) u
      ON u.kind = d.kind AND u.id = d.id
  `,
};

async function seed(sql: Sql) {
  const issueCount =
    datasets.workspaces * datasets.projectsPerWorkspace * datasets.issuesPerProject;
  const issueCommentCount = issueCount * datasets.commentsPerIssue;
  const initiativeCount = datasets.workspaces * datasets.initiativesPerWorkspace;
  const projectCount = datasets.workspaces * datasets.projectsPerWorkspace;
  const pageCount = projectCount * datasets.pagesPerProject;
  const userMax = datasets.extraWatchers;

  await sql.begin(async (tx) => {
    await tx.unsafe('SET LOCAL session_replication_role = replica');
    await tx.unsafe(`
      INSERT INTO "user" (id, name, email, email_verified, username, display_username, role, active)
      SELECT 'bench-user-' || i, 'Bench User ' || i, 'bench-' || i || '@example.com',
        true, 'bench-user-' || i, 'Bench User ' || i, 'user', true
      FROM generate_series(0, ${userMax}) i;

      INSERT INTO workspace (id, name, slug)
      SELECT i, 'Bench workspace ' || i, 'bench-ws-' || i
      FROM generate_series(1, ${datasets.workspaces}) i;

      INSERT INTO team (id, workspace_id, name, slug)
      SELECT i, i, 'Bench team ' || i, 'bench-team-' || i
      FROM generate_series(1, ${datasets.workspaces}) i;

      INSERT INTO project (id, team_id, key, name, next_sequence)
      SELECT g, ((g - 1) / ${datasets.projectsPerWorkspace}) + 1, 'BP' || g,
        'Bench project ' || g, 1000
      FROM generate_series(1, ${projectCount}) g;

      INSERT INTO project_column (id, project_id, name, state_type, position)
      SELECT g, g, 'Todo', 'unstarted', 1000
      FROM generate_series(1, ${projectCount}) g;

      INSERT INTO issue (id, project_id, sequence_number, column_id, title, description)
      SELECT g, ((g - 1) / ${datasets.issuesPerProject}) + 1,
        ((g - 1) % ${datasets.issuesPerProject}) + 1,
        ((g - 1) / ${datasets.issuesPerProject}) + 1,
        'Bench issue ' || g, ''
      FROM generate_series(1, ${issueCount}) g;

      INSERT INTO issue_watcher (issue_id, user_id, subscribed)
      SELECT g, 'bench-user-' || u, true
      FROM generate_series(1, ${issueCount}) g
      CROSS JOIN generate_series(0, ${userMax}) u;

      INSERT INTO issue_activity (id, issue_id, kind, actor_user_id, actor_name, body, created_at)
      SELECT g, ((g - 1) / ${datasets.commentsPerIssue}) + 1, 'comment',
        'bench-user-1', 'Bench User 1', 'Synthetic comment ' || g,
        now() - (g || ' seconds')::interval
      FROM generate_series(1, ${issueCommentCount}) g;

      INSERT INTO initiative (id, workspace_id, team_id, title)
      SELECT g, ((g - 1) / ${datasets.initiativesPerWorkspace}) + 1,
        ((g - 1) / ${datasets.initiativesPerWorkspace}) + 1,
        'Bench initiative ' || g
      FROM generate_series(1, ${initiativeCount}) g;

      INSERT INTO initiative_watcher (initiative_id, user_id, subscribed)
      SELECT g, 'bench-user-' || u, true
      FROM generate_series(1, ${initiativeCount}) g
      CROSS JOIN generate_series(0, ${userMax}) u;

      INSERT INTO issue_activity
        (id, initiative_id, kind, actor_user_id, actor_name, body, created_at)
      SELECT ${issueCommentCount} + g, g, 'comment',
        'bench-user-1', 'Bench User 1', 'Synthetic initiative comment ' || g,
        now() - (g || ' seconds')::interval
      FROM generate_series(1, ${initiativeCount}) g;

      INSERT INTO project_document (id, workspace_id, team_id, project_id, title, content, position)
      SELECT g, (((g - 1) / ${datasets.pagesPerProject}) / ${datasets.projectsPerWorkspace}) + 1,
        (((g - 1) / ${datasets.pagesPerProject}) / ${datasets.projectsPerWorkspace}) + 1,
        ((g - 1) / ${datasets.pagesPerProject}) + 1,
        'Bench page ' || g, '', 1000
      FROM generate_series(1, ${pageCount}) g;

      INSERT INTO document_comment (id, document_id, author_id, body, created_at)
      SELECT md5('bench-document-comment-' || g)::uuid, g, 'bench-user-1',
        'Synthetic page comment ' || g, now() - (g || ' seconds')::interval
      FROM generate_series(1, ${pageCount}) g;

      INSERT INTO document_watcher (document_id, user_id, subscribed)
      SELECT g, 'bench-user-' || u, true
      FROM generate_series(1, ${pageCount}) g
      CROSS JOIN generate_series(0, ${userMax}) u;

      INSERT INTO notification
        (user_id, project_id, workspace_id, issue_id, source_activity_id, type,
         actor_user_id, actor_name, read_at, created_at)
      SELECT 'bench-user-' || u, p.id, t.workspace_id, ia.issue_id, ia.id,
        CASE WHEN ia.id % 17 = 0 THEN 'mentioned' ELSE 'commented' END,
        'bench-user-3', 'Bench User 3',
        CASE WHEN ia.id % 5 = 0 THEN now() ELSE NULL END,
        now() - (ia.id || ' seconds')::interval
      FROM issue_activity ia
      JOIN issue i ON i.id = ia.issue_id
      JOIN project p ON p.id = i.project_id
      JOIN team t ON t.id = p.team_id
      CROSS JOIN generate_series(0, ${userMax}) u
      WHERE ia.initiative_id IS NULL AND ia.kind = 'comment';

      INSERT INTO notification
        (user_id, project_id, workspace_id, document_id, document_comment_id, type,
         actor_user_id, actor_name, read_at, created_at)
      SELECT 'bench-user-' || u, d.project_id, d.workspace_id, d.id, dc.id,
        CASE WHEN dc.document_id % 19 = 0 THEN 'mentioned' ELSE 'commented' END,
        'bench-user-3', 'Bench User 3',
        CASE WHEN dc.document_id % 5 = 0 THEN now() ELSE NULL END,
        now() - (dc.document_id || ' seconds')::interval
      FROM document_comment dc
      JOIN project_document d ON d.id = dc.document_id
      CROSS JOIN generate_series(0, ${userMax}) u;

      INSERT INTO notification
        (user_id, workspace_id, initiative_id, source_activity_id, type,
         actor_user_id, actor_name, read_at, created_at)
      SELECT 'bench-user-' || u, init.workspace_id, init.id, ia.id,
        CASE WHEN ia.id % 13 = 0 THEN 'mentioned' ELSE 'commented' END,
        'bench-user-3', 'Bench User 3',
        CASE WHEN ia.id % 5 = 0 THEN now() ELSE NULL END,
        now() - (ia.id || ' seconds')::interval
      FROM issue_activity ia
      JOIN initiative init ON init.id = ia.initiative_id
      CROSS JOIN generate_series(0, ${userMax}) u
      WHERE ia.initiative_id IS NOT NULL AND ia.kind = 'comment';
    `);
  });
  await sql.unsafe('ANALYZE');
}

async function seedCounts(sql: Sql) {
  const [row] = await sql<Record<string, number>[]>`
    SELECT
      (SELECT count(*)::int FROM issue) AS issues,
      (SELECT count(*)::int FROM issue_watcher) AS issue_watchers,
      (SELECT count(*)::int FROM issue_activity) AS activities,
      (SELECT count(*)::int FROM project_document) AS documents,
      (SELECT count(*)::int FROM initiative) AS initiatives,
      (SELECT count(*)::int FROM notification) AS notifications,
      (SELECT count(*)::int FROM notification
        WHERE user_id = ${sourceUserId} AND read_at IS NULL) AS user_unread,
      (SELECT count(*)::int FROM notification
        WHERE user_id = ${sourceUserId} AND workspace_id = ${targetWorkspaceId}
          AND read_at IS NULL) AS workspace_user_unread
  `;
  return row!;
}

async function setIndexes(sql: Sql, state: 'old' | 'new') {
  if (state === 'old') {
    await sql
      .unsafe(
        'DROP INDEX IF EXISTS "issue_watcher_user_idx"; ' +
          'DROP INDEX IF EXISTS "notification_document_idx"; ' +
          'DROP INDEX IF EXISTS "notification_user_initiative_idx";',
      )
      .simple();
  } else {
    const migration = await Bun.file(
      join(root, 'packages/db/drizzle-build/0256_notification_query_indexes.sql'),
    ).text();
    await sql.unsafe(migration.replaceAll('--> statement-breakpoint', '')).simple();
  }
  await sql.unsafe('ANALYZE');
}

async function explain(sql: Sql, text: string, params: unknown[]) {
  const rows = await sql.unsafe(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
    params as never[],
  );
  return (rows[0] as Record<string, unknown>)['QUERY PLAN'];
}

function percentiles(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (fraction: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!;
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  return {
    min: sorted[0]!,
    mean: Number(mean.toFixed(3)),
    p50: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1]!,
  };
}

async function measure(
  name: string,
  query: { listSql: string; countSql: string },
  state: 'old' | 'new',
  sql: Sql,
) {
  const listParams = [sourceUserId, targetWorkspaceId, listLimit];
  const countParams = [sourceUserId, targetWorkspaceId];
  await setIndexes(sql, state);
  const planClient = postgres(tempUrl.toString(), {
    max: 1,
    prepare: false,
    onnotice: () => {},
  });
  let listPlan: unknown;
  let countPlan: unknown;
  try {
    listPlan = await explain(planClient, query.listSql, listParams);
    countPlan = await explain(planClient, query.countSql, countParams);
  } finally {
    await planClient.end();
  }
  const clients = await Promise.all(
    Array.from({ length: clientsCount }, () =>
      postgres(tempUrl.toString(), { max: 1, prepare: false, onnotice: () => {} }),
    ),
  );
  try {
    const run = async (client: Sql) => {
      await client.unsafe(query.listSql, listParams as never[]);
      await client.unsafe(query.countSql, countParams as never[]);
    };
    await Promise.all(clients.map(run));
    await Promise.all(clients.map(run));
    const durations: number[] = [];
    const start = performance.now();
    await Promise.all(
      clients.map(async (client) => {
        for (let i = 0; i < requestsPerClient; i += 1) {
          const started = performance.now();
          await run(client);
          durations.push(Number((performance.now() - started).toFixed(3)));
        }
      }),
    );
    const wallMs = Number((performance.now() - start).toFixed(3));
    return {
      name,
      indexState: state,
      clients: clientsCount,
      requests: clientsCount * requestsPerClient,
      queriesPerRequest: 2,
      totalQueries: clientsCount * requestsPerClient * 2,
      wallMs,
      requestMs: percentiles(durations),
      rawRequestMs: durations,
      plans: { list: listPlan, count: countPlan },
    };
  } finally {
    await Promise.all(clients.map((client) => client.end()));
  }
}

async function main() {
  await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
  let sql: Sql | null = null;
  try {
    const env: Record<string, string | undefined> = {
      ...process.env,
      DATABASE_URL: tempUrl.toString(),
      SKIP_PRE_MIGRATION_BACKUP: '1',
    };
    delete env.BUILD_MIGRATIONS_DIR;
    const migrate = Bun.spawn(
      [process.execPath, '--no-env-file', join(root, 'packages/db/src/migrate.ts')],
      { env, stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(30_000) },
    );
    const [exit, , stderr] = await Promise.all([
      migrate.exited,
      migrate.stdout.text(),
      migrate.stderr.text(),
    ]);
    if (exit !== 0) throw new Error(`migrate failed: ${stderr}`);

    sql = postgres(tempUrl.toString(), { max: 1, prepare: false, onnotice: () => {} });
    await seed(sql);
    const counts = await seedCounts(sql);
    const [version] = await sql<{ version: string }[]>`
      SELECT current_setting('server_version') AS version
    `;

    const params = [sourceUserId, targetWorkspaceId, listLimit];
    const countParams = [sourceUserId, targetWorkspaceId];
    const results = new Map<string, { list: unknown; count: unknown }>();
    for (const [name, query] of [
      ['baseline', baseline],
      ['candidate_unfiltered', candidateUnfiltered],
      ['candidate', candidate],
    ] as const) {
      const list = await sql.unsafe(query.listSql, params as never[]);
      const count = await sql.unsafe(query.countSql, countParams as never[]);
      results.set(name, { list, count });
    }
    const reference = JSON.stringify(results.get('baseline'));
    for (const [name, result] of results) {
      if (JSON.stringify(result) !== reference) {
        throw new Error(`${name} differs from baseline: ${JSON.stringify(result)}`);
      }
    }

    const variants = [];
    for (const [name, query, state] of [
      ['baseline', baseline, 'old'],
      ['candidate_unfiltered', candidateUnfiltered, 'new'],
      ['candidate', candidate, 'new'],
    ] as const) {
      variants.push(await measure(name, query, state, sql));
    }
    process.stdout.write(
      `${JSON.stringify(
        {
          postgres: version.version,
          parameters: {
            sourceUserId,
            targetWorkspaceId,
            listLimit,
            clients: clientsCount,
            requestsPerClient,
          },
          dataset: datasets,
          counts,
          result: results.get('candidate'),
          variants,
        },
        null,
        2,
      )}\n`,
    );
  } finally {
    if (sql) await sql.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.end();
  }
}

await main();
