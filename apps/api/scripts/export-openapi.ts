const origin = 'http://localhost:3000';

if (import.meta.main) {
  process.env.API_URL = origin;
  process.env.APP_URL = origin;
  // App initialization needs a database URL. Point it at an unusable Unix socket directory.
  process.env.PGHOST = '/dev/null';
  process.env.DATABASE_URL = 'postgresql:///openapi';

  const { openApiDocument } = await import('../src/app');
  await Bun.write(new URL('../openapi.json', import.meta.url), serializeOpenApi(openApiDocument));
}

export function serializeOpenApi(document: unknown) {
  return (
    JSON.stringify(
      document,
      (_key, value: unknown) => {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
        const record = value as Record<string, unknown>;
        return Object.fromEntries(
          Object.keys(record)
            .sort()
            .map((key) => [key, record[key]]),
        );
      },
      1,
    ) + '\n'
  );
}
