/**
 * The `ipynb-source-v1` text view of a Jupyter notebook.
 *
 * ## Why a view
 *
 * A `.ipynb` file's bytes change whenever a cell runs: outputs, execution
 * counts and metadata are stored in the same JSON as the code. Hashing those
 * bytes would make every run look like an edit made outside the recording. So
 * a notebook is recorded as a deterministic plain-text view of its cell
 * SOURCES, and every hash and offset the recorder logs for that path refers to
 * the view, not to the file (see `DocOpenPayload.view`).
 *
 * ## The definition (pinned by vectors in `notebook-view.test.ts`)
 *
 *   view(nb) = concat over cells, in notebook order, of
 *                "# %% [" + cell_type + "] id=" + cell_id + "\n"
 *                + source
 *                + "\n"
 *
 * - `cell_type` is `code`, `markdown` or `raw`; `cell_id` is the nbformat 4.5
 *   cell `id`. Notebooks without ids (nbformat < 4.5) have no view.
 * - `source` is the cell source as one string: nbformat's line array joined
 *   with no separator, exactly as nbformat defines it.
 * - A notebook with no cells has the empty string as its view.
 * - Outputs, `execution_count`, cell and notebook metadata, and attachments
 *   are excluded.
 * - Nothing is escaped. A source line that looks like a header stays as typed;
 *   both sides build the same text, so hashes are unaffected.
 * - Nothing is normalized. A `\r` (alone or in `\r\n`) is an ordinary
 *   character, matching `analysis-core`'s `applyDocChange`, which splits lines
 *   on `\n` only.
 *
 * Changing any byte of this definition changes every recorded notebook hash.
 * A different view is a new view id, never an edit to this one.
 *
 * Pure and isomorphic: the recorder (in the browser) and the analysis engine
 * call the same function, so there is exactly one definition.
 */

import { sha256Hex } from './hash-chain.js';
import { ok, err, type Result } from './result.js';

/** The view id recorded in `DocOpenPayload.view`. */
export const IPYNB_SOURCE_V1 = 'ipynb-source-v1';

/** Every view a `doc.open` may declare. */
export type DocView = typeof IPYNB_SOURCE_V1;

export type NotebookCellType = 'code' | 'markdown' | 'raw';

/** The part of an nbformat cell that the view reads. */
export type NotebookCell = {
  id: string;
  cell_type: NotebookCellType;
  source: string;
};

/**
 * Why a notebook has no view.
 *
 * - `not_a_notebook`: not UTF-8, not JSON, no `cells` array, or a cell whose
 *   `cell_type` or `source` is not nbformat-shaped.
 * - `missing_cell_id`: a cell has no non-empty string `id` (nbformat < 4.5).
 * - `duplicate_cell_id`: two cells share an id, which nbformat 4.5 forbids.
 */
export type NotebookViewProblem = 'not_a_notebook' | 'missing_cell_id' | 'duplicate_cell_id';

const CELL_TYPES: ReadonlySet<string> = new Set<NotebookCellType>(['code', 'markdown', 'raw']);

/** One cell's header line, including its trailing newline. */
export function ipynbCellHeader(cell: Pick<NotebookCell, 'id' | 'cell_type'>): string {
  return `# %% [${cell.cell_type}] id=${cell.id}\n`;
}

/** The `ipynb-source-v1` view of already-extracted cells. */
export function ipynbSourceView(cells: readonly NotebookCell[]): string {
  let view = '';
  for (const cell of cells) view += `${ipynbCellHeader(cell)}${cell.source}\n`;
  return view;
}

function sourceText(source: unknown): string | null {
  if (typeof source === 'string') return source;
  if (Array.isArray(source) && source.every((line) => typeof line === 'string')) {
    return source.join('');
  }
  return null;
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    // `fatal`: invalid UTF-8 is not a notebook, rather than a string of
    // replacement characters that would hash to something nobody recorded.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Read the cells of an nbformat JSON document. Never throws.
 *
 * Bytes are decoded as UTF-8 (nbformat's encoding); a leading byte-order mark
 * is dropped by the decoder. Only the fields the view reads are checked.
 */
export function notebookCells(
  notebook: string | Uint8Array,
): Result<NotebookCell[], NotebookViewProblem> {
  const text = typeof notebook === 'string' ? notebook : decodeUtf8(notebook);
  if (text === null) return err('not_a_notebook');

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return err('not_a_notebook');
  }
  if (typeof parsed !== 'object' || parsed === null) return err('not_a_notebook');
  const rawCells = (parsed as { cells?: unknown }).cells;
  if (!Array.isArray(rawCells)) return err('not_a_notebook');

  const cells: NotebookCell[] = [];
  for (const raw of rawCells as unknown[]) {
    if (typeof raw !== 'object' || raw === null) return err('not_a_notebook');
    const { id, cell_type, source } = raw as Record<string, unknown>;
    const text = sourceText(source);
    if (typeof cell_type !== 'string' || !CELL_TYPES.has(cell_type) || text === null) {
      return err('not_a_notebook');
    }
    cells.push({
      id: typeof id === 'string' ? id : '',
      cell_type: cell_type as NotebookCellType,
      source: text,
    });
  }

  const seen = new Set<string>();
  for (const cell of cells) {
    if (cell.id === '') return err('missing_cell_id');
    if (seen.has(cell.id)) return err('duplicate_cell_id');
    seen.add(cell.id);
  }
  return ok(cells);
}

/** The `ipynb-source-v1` view of a notebook file and its sha256. Never throws. */
export function ipynbSourceViewOf(
  notebook: string | Uint8Array,
): Result<{ view: string; sha256: string }, NotebookViewProblem> {
  const cells = notebookCells(notebook);
  if (!cells.ok) return cells;
  const view = ipynbSourceView(cells.value);
  return ok({ view, sha256: sha256Hex(view) });
}

// ---------------------------------------------------------------------------
// Parsing a view back into cells (request 5)
// ---------------------------------------------------------------------------

/** A cell read back out of a view, with where its header sits. */
export type ParsedNotebookCell = NotebookCell & {
  /**
   * 0-based line of the cell's header in the view. The cell's source starts on
   * the next line, so view line `header_line + 1 + n` is source line `n`.
   */
  header_line: number;
};

/**
 * Why a string is not a view.
 *
 * - `no_leading_header`: non-empty text whose first line is not a header.
 * - `missing_final_newline`: the text does not end in `\n`; every cell's
 *   source is followed by one.
 * - `missing_cell_body`: the text ends straight after a header; even an empty
 *   source is followed by a `\n`, so a cell always has at least one line.
 */
export type NotebookViewParseProblem =
  | 'no_leading_header'
  | 'missing_final_newline'
  | 'missing_cell_body';

/**
 * A header line, without its newline: the whole line, exactly. The id is the
 * rest of the line (`[^\n]`, not `.`, which would stop at a `\r`), so any id
 * the projection can write parses back.
 */
const HEADER_RE = /^# %% \[(code|markdown|raw)\] id=([^\n]+)$/;

/**
 * The cells of an `ipynb-source-v1` view: the inverse of
 * {@link ipynbSourceView}, so the analyzer and the recorder agree on where
 * each cell starts.
 *
 * Lines are split on `\n` only; a `\r` is an ordinary character, as in the
 * projection. A line is a header only when it matches the header format
 * exactly AND is not the first line after a header: the projection always
 * writes at least one line (the source's terminating `\n`) after a header, so
 * that line is always source, whatever it looks like. A header-shaped line
 * further into a source still starts a new cell; nothing is escaped, so that
 * case cannot be told apart, and the viewer shows such a cell as two (the
 * request 2 decision). Duplicate ids are therefore not an error here.
 *
 * Whenever this returns cells, `ipynbSourceView(cells)` is exactly `view`.
 */
export function parseIpynbSourceView(
  view: string,
): Result<ParsedNotebookCell[], NotebookViewParseProblem> {
  if (view === '') return ok([]);
  if (!view.endsWith('\n')) return err('missing_final_newline');

  const lines = view.slice(0, -1).split('\n');
  const cells: ParsedNotebookCell[] = [];
  let current: { cell: ParsedNotebookCell; body: string[] } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const header = HEADER_RE.exec(line);
    const startsCell = header !== null && (current === null || current.body.length > 0);
    if (startsCell) {
      if (current !== null) cells.push({ ...current.cell, source: current.body.join('\n') });
      current = {
        cell: {
          id: header[2] as string,
          cell_type: header[1] as NotebookCellType,
          source: '',
          header_line: i,
        },
        body: [],
      };
    } else if (current === null) {
      return err('no_leading_header');
    } else {
      current.body.push(line);
    }
  }

  if (current === null || current.body.length === 0) return err('missing_cell_body');
  cells.push({ ...current.cell, source: current.body.join('\n') });
  return ok(cells);
}
