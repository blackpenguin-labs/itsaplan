// A chat turn may carry the model and effort the member picked. The runner hands it to the
// operator's selection wrapper, which starts the CLI with that choice and reports on fd 3
// what it applied. Only that report counts as an acknowledgement.

export const SELECTION_PROTOCOL = 'codex-v1';

interface Options {
  model: string;
  effort: string;
}

export type Selection = { version: 1; agent: 'codex' } & (
  { mode: 'reset' } | ({ mode: 'exact' } & Options)
);

export type Receipt = Options & {
  messageId: number;
  version: 1;
  agent: 'codex';
  mode: Selection['mode'];
};

const MODELS = ['gpt-6.3-astra', 'gpt-6.2-sol'];
const EFFORTS = ['low', 'medium', 'high'];

function allowedPair(value: Partial<Options>): boolean {
  return MODELS.includes(value.model ?? '') && EFFORTS.includes(value.effort ?? '');
}

export function validSelection(value: unknown): value is Selection {
  const s = value as Selection | undefined;
  if (s?.version !== 1 || s.agent !== 'codex') return false;
  const size = Object.keys(s).length;
  return (s.mode === 'reset' && size === 3) || (s.mode === 'exact' && size === 5 && allowedPair(s));
}

// The longest receipt the runner reads. A wrapper that writes more is broken.
export const RECEIPT_LIMIT = 1024;

export function parseReceipt(text: string, messageId: number, selection: Selection): Receipt {
  let value: Partial<Receipt> | undefined;
  try {
    value = JSON.parse(text) as Partial<Receipt>;
  } catch {
    // Reported below.
  }
  if (
    value?.messageId !== messageId ||
    value.mode !== selection.mode ||
    value.agent !== 'codex' ||
    value.version !== 1 ||
    !allowedPair(value) ||
    (selection.mode === 'exact' &&
      (value.model !== selection.model || value.effort !== selection.effort))
  ) {
    throw new Error('Invalid selection receipt');
  }
  return value as Receipt;
}
