export const CATALOG_LIMIT = 16 * 1024;
export const SELECTION_PROTOCOL = 'selection-v2';
export const LEGACY_PROTOCOL = 'codex-v1';
// Error code of a 400 that refuses the advertised catalog and nothing else in the request.
export const CATALOG_REJECTED = 'CHAT_CATALOG_REJECTED';

export type Applied = { model: string | null; effort: string | null };
export type Catalog = {
  version: 2;
  agent: string;
  default: Applied;
  models: { id: string; label: string; efforts: string[] }[];
};

export type Selection = { version: 1 | 2; agent: string } & (
  { mode: 'reset' } | { mode: 'exact'; model: string; effort: string }
);

export type Receipt = Applied &
  Pick<Selection, 'version' | 'agent' | 'mode'> & { messageId: number };

const efforts = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function fields(value: unknown, count: number) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === count
  );
}

function text(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    !/[\uD800-\uDFFF]/u.test(value) &&
    !value.includes('\0')
  );
}

export function validCatalog(value: unknown, agent: string): value is Catalog {
  const c = value as Catalog;
  if (
    !fields(c, 4) ||
    c.version !== 2 ||
    !text(c.agent) ||
    c.agent !== agent ||
    !fields(c.default, 2) ||
    !Array.isArray(c.models)
  )
    return false;
  const ids = new Set<string>();
  for (const model of c.models) {
    if (
      !fields(model, 3) ||
      !text(model.id) ||
      !text(model.label) ||
      ids.has(model.id) ||
      !Array.isArray(model.efforts) ||
      !model.efforts.length ||
      new Set(model.efforts).size !== model.efforts.length ||
      !model.efforts.every((level) => efforts.has(level))
    )
      return false;
    ids.add(model.id);
  }
  const { model, effort } = c.default;
  if (effort !== null && !efforts.has(effort)) return false;
  if (model === null) return true;
  if (!text(model)) return false;
  if (!c.models.length) return true;
  const option = c.models.find((item) => item.id === model);
  return !!option && (effort === null || option.efforts.includes(effort));
}

export function validSelection(value: unknown, catalog: Catalog | undefined): value is Selection {
  const s = value as Selection;
  if (
    !catalog?.models.length ||
    (s?.version !== 1 && s?.version !== 2) ||
    s.agent !== catalog.agent
  )
    return false;
  if (s.mode === 'reset') return fields(s, 3);
  return (
    s.mode === 'exact' &&
    fields(s, 5) &&
    catalog.models.some((model) => model.id === s.model && model.efforts.includes(s.effort))
  );
}

export function validReceipt(
  value: unknown,
  messageId: number,
  selection: Selection,
  defaults?: Applied,
): value is Receipt {
  const r = value as Receipt;
  const expected = selection.mode === 'exact' ? selection : defaults;
  if (!expected) return false;
  const { model, effort } = expected;
  return (
    fields(r, 6) &&
    r.messageId === messageId &&
    r.agent === selection.agent &&
    r.version === selection.version &&
    r.mode === selection.mode &&
    r.model === (model && effort ? model.replaceAll('{effort}', effort) : model) &&
    r.effort === effort
  );
}
