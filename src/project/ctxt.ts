/**
 * CTXT, Cognigy's text format for knowledge sources (SPEC.md §13 Q7): a
 * header of `` `key: value` `` lines, then chunks separated by blank lines,
 * each optionally ending in `` `key: value` `` metadata lines. Pure: no I/O.
 *
 * cgy writes one canonical form (spike C3, C4): header `version` and `tags`
 * only, chunk text with trailing spaces trimmed, metadata keys sorted, values
 * as text. The platform keeps that form exactly, so a deployed source never
 * shows as changed. Files in git are read through the same form.
 */

export interface CtxtChunk {
  text: string;
  data?: Record<string, unknown>;
}

export interface CtxtSource {
  tags?: string[];
  chunks: CtxtChunk[];
}

const META = /^`([^`:\s][^`:]*):\s?(.*)`$/;

function value(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(String).join(', ')}]`;
  return typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
}

const metaLine = (k: string, v: unknown): string => `\`${k}: ${value(v)}\``;
const cleanText = (text: string): string =>
  text
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim();

export function renderCtxt(source: CtxtSource): string {
  const header = [metaLine('version', 1)];
  if (source.tags && source.tags.length > 0) header.push(metaLine('tags', source.tags));
  const chunks = source.chunks
    .map((c) => {
      const data = Object.entries(c.data ?? {})
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .sort(([a], [b]) => a.localeCompare(b));
      return [cleanText(c.text), ...data.map(([k, v]) => metaLine(k, v))].filter(Boolean).join('\n');
    })
    .filter(Boolean);
  return `${[header.join('\n'), ...chunks].join('\n\n')}\n`;
}

/** Reads CTXT text; lenient, like the platform: blank lines end a chunk. */
export function parseCtxt(text: string): CtxtSource {
  const blocks = text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((b) => b.split('\n').filter((l, i, all) => !(l.trim() === '' && (i === 0 || i === all.length - 1))))
    .filter((lines) => lines.some((l) => l.trim() !== ''));
  const out: CtxtSource = { chunks: [] };
  const first = blocks[0];
  if (first && first.every((l) => META.test(l.trim()))) {
    blocks.shift();
    for (const l of first) {
      const [, k, v] = META.exec(l.trim()) as RegExpExecArray;
      if (k === 'tags') out.tags = (v as string).replace(/^\[|\]$/g, '').split(',').map((t) => t.trim()).filter(Boolean);
    }
  }
  for (const lines of blocks) {
    const data: Record<string, string> = {};
    while (lines.length > 1 && META.test((lines.at(-1) as string).trim())) {
      const [, k, v] = META.exec((lines.pop() as string).trim()) as RegExpExecArray;
      data[k as string] = v as string;
    }
    const chunk: CtxtChunk = { text: lines.join('\n') };
    if (Object.keys(data).length > 0) chunk.data = data;
    out.chunks.push(chunk);
  }
  return out;
}

/** The canonical form of CTXT text (what pull would write after a deploy). */
export function canonicalCtxt(text: string): string {
  return renderCtxt(parseCtxt(text));
}

/**
 * Why a chunk from Cognigy does not survive CTXT as it is, if it does not:
 * it changes on its first deploy from git (spike C3).
 */
export function inexactChunk(chunk: CtxtChunk & { disabled?: boolean }): string | undefined {
  if (chunk.disabled) return 'disabled (CTXT has no disabled chunks)';
  const text = cleanText(chunk.text);
  if (/\n[ \t]*\n/.test(text)) return 'has a blank line (it becomes two chunks)';
  const last = text.split('\n').at(-1) ?? '';
  if (META.test(last.trim())) return 'ends in a `key: value` line (it becomes metadata)';
  return undefined;
}
