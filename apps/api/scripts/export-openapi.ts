import { STATUS_CODES } from 'node:http';
import { normalizeOpenApiDocument } from '../src/openapi';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeSchema(value: unknown): unknown {
  if (!isRecord(value)) return value;

  for (const key of ['properties', 'patternProperties', 'dependentSchemas', '$defs']) {
    const schemas = value[key];
    if (!isRecord(schemas)) continue;
    for (const name of Object.keys(schemas)) schemas[name] = normalizeSchema(schemas[name]);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
    const schemas = value[key];
    if (Array.isArray(schemas)) value[key] = schemas.map(normalizeSchema);
  }
  for (const key of [
    'items',
    'additionalProperties',
    'unevaluatedItems',
    'unevaluatedProperties',
    'propertyNames',
    'contains',
    'not',
    'if',
    'then',
    'else',
  ]) {
    if (key in value) value[key] = normalizeSchema(value[key]);
  }

  const nullable = value.nullable === true;
  delete value.nullable;
  const allowsNull = [value.anyOf, value.oneOf].some(
    (branches) => Array.isArray(branches) && branches.some((branch) => branch?.type === 'null'),
  );
  return nullable && !allowsNull ? { anyOf: [value, { type: 'null' }] } : value;
}

function normalizeInlineSchemas(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) normalizeInlineSchemas(item);
  } else if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (key === 'schema') {
        value[key] = normalizeSchema(child);
      } else if (key !== 'example' && key !== 'examples' && !key.startsWith('x-')) {
        normalizeInlineSchemas(child);
      }
    }
  }
}

function normalizeForExport(document: Parameters<typeof normalizeOpenApiDocument>[0]) {
  const normalized = normalizeOpenApiDocument(document);
  normalized.openapi = '3.1.0';
  normalizeInlineSchemas(normalized.paths);

  const { schemas, ...components } = normalized.components ?? {};
  normalizeInlineSchemas(components);
  for (const [name, schema] of Object.entries(schemas ?? {})) {
    if (schemas) schemas[name] = normalizeSchema(schema) as typeof schema;
  }

  for (const path of Object.values(normalized.paths)) {
    for (const operation of Object.values(path ?? {})) {
      if (!isRecord(operation) || !isRecord(operation.responses)) continue;
      for (const [status, response] of Object.entries(operation.responses)) {
        if (!isRecord(response) || '$ref' in response) continue;
        response.description ??= STATUS_CODES[status] ?? 'Response';
        // Swagger duplicates schema keywords outside content.*.schema.
        delete response.items;
        delete response.anyOf;
        delete response.nullable;
      }
    }
  }
  return normalized;
}

function serializeOpenApi(document: unknown) {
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

const origin = 'http://localhost:3000';
process.env.API_URL = origin;
process.env.APP_URL = origin;
// App initialization needs a database URL. Point it at an unusable Unix socket directory.
process.env.PGHOST = '/dev/null';
process.env.DATABASE_URL = 'postgresql:///openapi';

const { app } = await import('../src/app');
// Read the Swagger handler before Elysia compiles and mutates route validators.
const route = app.routes.find(({ method, path }) => method === 'GET' && path === '/docs/json');
if (typeof route?.handler !== 'function') throw new Error('Swagger JSON handler is missing');

const document: unknown = JSON.parse(JSON.stringify(Reflect.apply(route.handler, undefined, [])));
if (!isRecord(document) || !isRecord(document.paths)) {
  throw new Error('Swagger did not generate an OpenAPI document');
}

const output = process.argv[2] ?? new URL('../openapi.json', import.meta.url);
await Bun.write(
  output,
  serializeOpenApi(normalizeForExport(document as Parameters<typeof normalizeOpenApiDocument>[0])),
);
