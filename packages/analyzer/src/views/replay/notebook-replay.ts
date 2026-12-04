/**
 * notebook-replay.ts — pure helpers behind the notebook replay (request 5).
 *
 * A notebook is recorded as its `ipynb-source-v1` text view (log-core
 * `notebook-view.ts`): every offset, hash and edit for the path refers to that
 * view. Replay reconstructs the view exactly as it reconstructs any other file,
 * then these helpers cut it back into cells and move the existing overlays
 * (paste / external-change marks, the student's caret) from view coordinates
 * into cell coordinates. `notebook-widget.ts` only draws what `notebookFrame`
 * returns, so everything here is testable without JupyterLab or a DOM.
 *
 * `cell.execute`, `cell.outputs_clear` (request 6) and `doc.language`
 * (request 9) are read untyped: their payload types arrive with those PRs.
 */

import {
  IPYNB_SOURCE_V1,
  parseIpynbSourceView,
  sha256Hex,
  type NotebookCellType,
  type ParsedNotebookCell,
} from '@provenance/log-core';
import type { IndexedEvent } from '@provenance/analysis-core/index/event-index.js';
import type { DecorationRun } from './replay-decoration-utils.js';
import type { ReplaySelection } from './cursor-position.js';

// ---------------------------------------------------------------------------
// Which paths are notebooks, and in which language
// ---------------------------------------------------------------------------

/**
 * An event's file path. The index fills `file` only for kinds it knows; the
 * notebook kinds read here carry a top-level `path` like the others.
 */
function pathOf(e: IndexedEvent): string | undefined {
  if (e.file !== undefined) return e.file;
  const p = (e.payload as { path?: unknown } | null)?.path;
  return typeof p === 'string' ? p : undefined;
}

/** True when any `doc.open` for `path` declares the `ipynb-source-v1` view. */
export function isNotebookPath(events: readonly IndexedEvent[], path: string): boolean {
  for (const e of events) {
    if (e.kind !== 'doc.open' || e.file !== path) continue;
    if ((e.payload as { view?: unknown }).view === IPYNB_SOURCE_V1) return true;
  }
  return false;
}

/**
 * The cells of a notebook's reconstructed view, or null when the text does not
 * parse as a view (a gap in the recording, say). Null means "show the text as
 * a plain file", never an error. Only call this for an `isNotebookPath` path.
 */
export function notebookCellsOf(content: string): ParsedNotebookCell[] | null {
  const parsed = parseIpynbSourceView(content);
  return parsed.ok ? parsed.value : null;
}

/** Used when no language was recorded: what nbformat assumes, and the common case. */
export const DEFAULT_NOTEBOOK_LANGUAGE = 'python';

/**
 * The notebook's kernel language at the playhead: the latest `doc.open`
 * `language` or `doc.language` for `path` at or before `currentGlobalIdx`.
 * Unknown (`null`, or never recorded) falls back to Python.
 */
export function notebookLanguageAt(
  events: readonly IndexedEvent[],
  currentGlobalIdx: number,
  path: string,
): string {
  let language: string | null = null;
  for (const e of events) {
    if (e.globalIdx > currentGlobalIdx) break;
    if (pathOf(e) !== path) continue;
    const kind = e.kind as string;
    if (kind === 'doc.open') {
      const l = (e.payload as { language?: unknown }).language;
      language = typeof l === 'string' ? l : null;
    } else if (kind === 'doc.language') {
      const l = (e.payload as { language?: unknown }).language;
      language = typeof l === 'string' ? l : null;
    }
  }
  return language ?? DEFAULT_NOTEBOOK_LANGUAGE;
}

// ---------------------------------------------------------------------------
// Cell magics
// ---------------------------------------------------------------------------

/**
 * How a cell's highlighting language is found: by language name, or (for
 * `%%writefile name`) by the file name being written.
 */
export type CellLanguage = { by: 'name'; value: string } | { by: 'filename'; value: string };

/** IPython cell magics whose body is another language. */
const MAGIC_LANGUAGES: Readonly<Record<string, string>> = {
  bash: 'shell',
  sh: 'shell',
  html: 'html',
  javascript: 'javascript',
  js: 'javascript',
  latex: 'latex',
  markdown: 'markdown',
  perl: 'perl',
  python: 'python',
  python2: 'python',
  python3: 'python',
  pypy: 'python',
  r: 'r',
  ruby: 'ruby',
  sql: 'sql',
  svg: 'xml',
};

/**
 * The highlighting language of one code cell. JupyterLab highlights every
 * code cell in the notebook's language; IPython cell magics (`%%sql`,
 * `%%bash`, `%%writefile x.js`, …) change what the body is, so the viewer
 * applies them itself. Magics are an IPython feature: other kernels'
 * notebooks use the notebook language throughout. Unknown magics (`%%time`,
 * `%%capture`, …) run their body as Python, so they keep it too.
 */
export function cellLanguage(source: string, notebookLanguage: string): CellLanguage {
  const fallback: CellLanguage = { by: 'name', value: notebookLanguage };
  if (notebookLanguage.toLowerCase() !== 'python') return fallback;
  const firstLine = source.split('\n', 1)[0] ?? '';
  const m = /^%%(\S+)(?:\s+(\S+))?/.exec(firstLine);
  if (m === null) return fallback;
  const name = (m[1] as string).toLowerCase();
  const arg = m[2];
  if (name === 'writefile' || name === 'file') {
    return arg !== undefined ? { by: 'filename', value: arg } : fallback;
  }
  if (name === 'script') {
    const interpreter = arg?.split('/').pop()?.toLowerCase();
    const lang = interpreter !== undefined ? MAGIC_LANGUAGES[interpreter] : undefined;
    return lang !== undefined ? { by: 'name', value: lang } : fallback;
  }
  const lang = MAGIC_LANGUAGES[name];
  return lang !== undefined ? { by: 'name', value: lang } : fallback;
}

// ---------------------------------------------------------------------------
// Cell runs
// ---------------------------------------------------------------------------

/** The latest recorded run of one cell, as the replay shows it. */
export type CellRun = {
  globalIdx: number;
  executionCount: number | null;
  status: 'ok' | 'error' | 'aborted';
  errorName?: string;
  outputCount: number;
  sourceSha256: string;
};

/**
 * Each cell's latest `cell.execute` for `path` at or before the playhead,
 * keyed by cell id. A `cell.outputs_clear` naming a cell removes its run, as
 * clearing outputs in Jupyter also clears the execution count.
 */
export function cellRunsAt(
  events: readonly IndexedEvent[],
  currentGlobalIdx: number,
  path: string,
): Map<string, CellRun> {
  const runs = new Map<string, CellRun>();
  for (const e of events) {
    if (e.globalIdx > currentGlobalIdx) break;
    if (pathOf(e) !== path) continue;
    const kind = e.kind as string;
    if (kind === 'cell.execute') {
      const p = e.payload as Record<string, unknown>;
      if (typeof p.cell_id !== 'string') continue;
      const status = p.status === 'error' || p.status === 'aborted' ? p.status : 'ok';
      runs.set(p.cell_id, {
        globalIdx: e.globalIdx,
        executionCount: typeof p.execution_count === 'number' ? p.execution_count : null,
        status,
        ...(typeof p.error_name === 'string' ? { errorName: p.error_name } : {}),
        outputCount: typeof p.output_count === 'number' ? p.output_count : 0,
        sourceSha256: typeof p.source_sha256 === 'string' ? p.source_sha256 : '',
      });
    } else if (kind === 'cell.outputs_clear') {
      const ids = (e.payload as { cell_ids?: unknown }).cell_ids;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') runs.delete(id);
    }
  }
  return runs;
}

/** One-line description of a run, for the prompt's tooltip. */
export function describeRun(run: CellRun, stale: boolean): string {
  const count = run.executionCount === null ? 'run' : `run [${run.executionCount}]`;
  const status =
    run.status === 'error'
      ? `error${run.errorName !== undefined ? ` ${run.errorName}` : ''}`
      : run.status === 'aborted'
        ? 'aborted'
        : 'ok';
  const outputs = `${run.outputCount} output${run.outputCount === 1 ? '' : 's'}`;
  return `${count} · ${status} · ${outputs}${stale ? ' · edited since this run' : ''}`;
}

// ---------------------------------------------------------------------------
// View coordinates → cell coordinates
// ---------------------------------------------------------------------------

/** A 0-based line/character position inside one cell's source. */
export type CellPos = { line: number; ch: number };

/** A paste / external-change mark inside one cell. `to` is exclusive. */
export type CellMark = { kind: DecorationRun['kind']; from: CellPos; to: CellPos };

/** First and last view line (0-based) holding a cell's source. */
function sourceLines(cell: ParsedNotebookCell): { first: number; last: number } {
  const n = cell.source.split('\n').length;
  return { first: cell.header_line + 1, last: cell.header_line + n };
}

function cmp(a: CellPos, b: CellPos): number {
  return a.line !== b.line ? a.line - b.line : a.ch - b.ch;
}

/**
 * The cell holding a view position (0-based line/character), and the position
 * inside its source. A position on a header line maps to the start of that
 * cell's source; one past the end of the view maps to the end of the last
 * cell. Null only when there are no cells.
 */
export function cellAt(
  cells: readonly ParsedNotebookCell[],
  pos: CellPos,
): { cellIndex: number; pos: CellPos } | null {
  for (let i = cells.length - 1; i >= 0; i--) {
    const cell = cells[i] as ParsedNotebookCell;
    if (pos.line < cell.header_line) continue;
    const { first, last } = sourceLines(cell);
    const lines = cell.source.split('\n');
    if (pos.line < first) return { cellIndex: i, pos: { line: 0, ch: 0 } };
    if (pos.line > last) {
      const lastLine = lines.length - 1;
      return { cellIndex: i, pos: { line: lastLine, ch: (lines[lastLine] as string).length } };
    }
    const line = pos.line - first;
    return { cellIndex: i, pos: { line, ch: Math.min(pos.ch, (lines[line] as string).length) } };
  }
  return null;
}

/**
 * Split view-coordinate decoration runs (1-based, end exclusive) into
 * per-cell marks. The part of a run on header lines is dropped: headers are
 * not shown, they are the cell boundaries.
 */
export function marksByCell(
  runs: readonly DecorationRun[],
  cells: readonly ParsedNotebookCell[],
): CellMark[][] {
  const out: CellMark[][] = cells.map(() => []);
  for (const run of runs) {
    const start: CellPos = { line: run.startLineNumber - 1, ch: run.startColumn - 1 };
    const end: CellPos = { line: run.endLineNumber - 1, ch: run.endColumn - 1 };
    cells.forEach((cell, i) => {
      const { first, last } = sourceLines(cell);
      const lines = cell.source.split('\n');
      const cellStart: CellPos = { line: first, ch: 0 };
      const cellEnd: CellPos = { line: last, ch: (lines[lines.length - 1] as string).length };
      const from = cmp(start, cellStart) > 0 ? start : cellStart;
      const to = cmp(end, cellEnd) < 0 ? end : cellEnd;
      if (cmp(from, to) >= 0) return;
      (out[i] as CellMark[]).push({
        kind: run.kind,
        from: { line: from.line - first, ch: from.ch },
        to: { line: to.line - first, ch: to.ch },
      });
    });
  }
  return out;
}

/** Offsets of the start of each `\n`-separated line of `text`. */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

/** The view offset of a position inside a cell, for hover attribution. */
export function viewOffset(
  cells: readonly ParsedNotebookCell[],
  starts: readonly number[],
  cellIndex: number,
  pos: CellPos,
): number | null {
  const cell = cells[cellIndex];
  if (cell === undefined) return null;
  const lineStart = starts[cell.header_line + 1 + pos.line];
  return lineStart === undefined ? null : lineStart + pos.ch;
}

// ---------------------------------------------------------------------------
// One frame
// ---------------------------------------------------------------------------

/** Everything the widget draws for one cell. */
export type CellFrame = {
  id: string;
  cellType: NotebookCellType;
  source: string;
  language: CellLanguage;
  marks: CellMark[];
  run: CellRun | null;
  /** The cell's source differs from the source of its latest run. */
  stale: boolean;
  caret: CellPos | null;
  selection: { from: CellPos; to: CellPos } | null;
};

export type NotebookFrame = {
  notebookLanguage: string;
  cells: CellFrame[];
  /** Index of the cell holding the student's caret, if any. */
  caretCell: number | null;
};

export type NotebookFrameInput = {
  cells: readonly ParsedNotebookCell[];
  runs: readonly DecorationRun[];
  selection: ReplaySelection | null;
  notebookLanguage: string;
  cellRuns: ReadonlyMap<string, CellRun>;
};

/** Cut one replay frame of a notebook into what each cell shows. */
export function notebookFrame(input: NotebookFrameInput): NotebookFrame {
  const { cells, notebookLanguage, cellRuns } = input;
  const marks = marksByCell(input.runs, cells);

  let caretCell: number | null = null;
  let caret: CellPos | null = null;
  let selection: CellFrame['selection'] = null;
  if (input.selection !== null) {
    const { range, wasSelection } = input.selection;
    const start = cellAt(cells, { line: range.start.line, ch: range.start.character });
    const end = cellAt(cells, { line: range.end.line, ch: range.end.character });
    const at = wasSelection ? end : start;
    if (at !== null) {
      caretCell = at.cellIndex;
      caret = at.pos;
      if (wasSelection && start !== null && end !== null && start.cellIndex === end.cellIndex) {
        selection = { from: start.pos, to: end.pos };
      }
    }
  }

  return {
    notebookLanguage,
    caretCell,
    cells: cells.map((cell, i) => {
      const run = cell.cell_type === 'code' ? (cellRuns.get(cell.id) ?? null) : null;
      return {
        id: cell.id,
        cellType: cell.cell_type,
        source: cell.source,
        language:
          cell.cell_type === 'code'
            ? cellLanguage(cell.source, notebookLanguage)
            : { by: 'name', value: cell.cell_type === 'markdown' ? 'markdown' : 'text' },
        marks: marks[i] as CellMark[],
        run,
        stale:
          run !== null && run.sourceSha256 !== '' && sha256Hex(cell.source) !== run.sourceSha256,
        caret: caretCell === i ? caret : null,
        selection: caretCell === i ? selection : null,
      };
    }),
  };
}
