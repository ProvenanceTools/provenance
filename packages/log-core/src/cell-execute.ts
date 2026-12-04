/**
 * Notebook cell runs: the output digest behind `cell.execute` (request 6).
 *
 * The payload types live in `events.ts` with every other payload; this module
 * holds the one piece of `cell.execute` that is a computation rather than a
 * shape — how a single notebook output becomes a {@link CellOutputDigest}. It is
 * here, in log-core, for the reason the hash chain is: the Jupyter recorder
 * computes it when a run ends, and a future ingest step may recompute it from a
 * submitted `.ipynb`, so there must be exactly one definition, pinned by
 * vectors (`cell-execute.json`).
 *
 * ## What is recorded, and what never is
 *
 * Output CONTENT is never recorded. It can be large, and it can contain personal
 * data a student printed. A digest records the output's type, its MIME types,
 * its size, and a sha256 — enough to say "the result of this run differed from
 * the last one" without the log carrying the result.
 *
 * ## The canonical form an output is hashed in
 *
 * An output is taken in its nbformat 4 JSON shape and normalized before JCS
 * canonicalization:
 *
 *  1. `transient` is dropped. nbformat defines it as runtime-only and never
 *     saved (it carries `display_id`), so a digest over it could never match
 *     the same output read back from a saved notebook.
 *  2. On an `execute_result`, `execution_count` is dropped. It changes on every
 *     run, so keeping it would make every re-run of an unchanged cell look like
 *     a changed result. The count is already the event's own
 *     `CellExecutePayload.execution_count`.
 *  3. nbformat "multiline strings" are joined: a `stream` output's `text`, and
 *     each value in `data` whose MIME type is not JSON. nbformat lets a writer
 *     store these either as one string or as an array of lines, and the two
 *     mean the same thing, so they must hash the same. JSON MIME types
 *     (`application/json`, `application/*+json`) are left alone, because there
 *     an array IS the value. An error's `traceback` is a list of lines rather
 *     than a multiline string, and is left as a list.
 *
 * Everything else — `metadata`, `name`, `ename`, `evalue`, unknown keys a newer
 * kernel adds — is kept as-is. `bytes` is the UTF-8 length of the canonical
 * JSON, and `sha256` is its hash.
 */

import { canonicalize } from './canonical.js';
import { sha256Hex } from './hash-chain.js';
import { ok, err, type Result } from './result.js';
import type { CellOutputDigest } from './events.js';

/**
 * The most output digests one `cell.execute` carries.
 *
 * JupyterLab merges consecutive stream output, so most runs produce zero to two
 * outputs; 32 is roughly 5 KB of digests. A run with more records the first 32
 * and says how many there were in `output_count`.
 */
export const CELL_EXECUTE_MAX_OUTPUTS = 32;

/** Why an output could not be digested. */
export type CellOutputProblem =
  /** The output is not a JSON object with a string `output_type`. */
  'not_an_output';

/** nbformat's JSON MIME types, whose values are JSON rather than multiline strings. */
const JSON_MIME_RE = /^application\/(.+\+)?json$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Join an nbformat multiline string stored as an array of lines; leave anything else alone. */
function joinMultiline(value: unknown): unknown {
  return Array.isArray(value) && value.every((line) => typeof line === 'string')
    ? value.join('')
    : value;
}

/**
 * The normalized form of one output, before canonicalization (see the module
 * docstring). Never mutates its input.
 */
export function normalizeCellOutput(
  output: unknown,
): Result<Record<string, unknown>, CellOutputProblem> {
  if (!isObject(output) || typeof output['output_type'] !== 'string') {
    return err('not_an_output');
  }
  const normalized: Record<string, unknown> = { ...output };
  delete normalized['transient'];
  if (normalized['output_type'] === 'execute_result') {
    delete normalized['execution_count'];
  }
  if (normalized['output_type'] === 'stream' && 'text' in normalized) {
    normalized['text'] = joinMultiline(normalized['text']);
  }
  const data = normalized['data'];
  if (isObject(data)) {
    const joined: Record<string, unknown> = {};
    for (const [mime, value] of Object.entries(data)) {
      joined[mime] = JSON_MIME_RE.test(mime) ? value : joinMultiline(value);
    }
    normalized['data'] = joined;
  }
  return ok(normalized);
}

/** The digest of one nbformat output. */
export function cellOutputDigest(output: unknown): Result<CellOutputDigest, CellOutputProblem> {
  const normalized = normalizeCellOutput(output);
  if (!normalized.ok) return normalized;
  const canonical = canonicalize(normalized.value);
  const data = normalized.value['data'];
  return ok({
    output_type: normalized.value['output_type'] as string,
    mime_types: isObject(data) ? Object.keys(data).sort() : [],
    bytes: new TextEncoder().encode(canonical).length,
    sha256: sha256Hex(canonical),
  });
}

/**
 * The `outputs` and `output_count` fields of a `cell.execute`, from a cell's
 * outputs in order: at most {@link CELL_EXECUTE_MAX_OUTPUTS} digests, and the
 * full count. Fails on the first output that is not an output.
 */
export function cellOutputDigests(
  outputs: readonly unknown[],
): Result<{ outputs: CellOutputDigest[]; output_count: number }, CellOutputProblem> {
  const digests: CellOutputDigest[] = [];
  for (const output of outputs.slice(0, CELL_EXECUTE_MAX_OUTPUTS)) {
    const digest = cellOutputDigest(output);
    if (!digest.ok) return digest;
    digests.push(digest.value);
  }
  return ok({ outputs: digests, output_count: outputs.length });
}
