/**
 * Builds a demo bundle for the notebook replay (request 5): a short, scripted
 * Jupyter session recorded the way a notebook recorder records one, packed as
 * a submission ZIP that the analyzer's `/local` route opens in the browser.
 *
 *   node --experimental-strip-types tools/notebook-replay-demo.ts <out.zip>
 *
 * Open the analyzer, go to `/local`, drop the ZIP, and open Replay. What to
 * look for, in order:
 *
 *   - `hw3.ipynb` replays as cells (JupyterLab's renderer), not as text.
 *   - Typing in the second code cell, with the student's caret following it.
 *   - Runs: `[1]`, `[2]` prompts appear as `cell.execute` events arrive.
 *   - A paste into the last cell, marked orange like any paste, highlighted
 *     as SQL because it starts with the `%%sql` cell magic.
 *   - That cell's run fails (red prompt); the student inserts a cell above it
 *     with `%load_ext sql`, runs both, and it succeeds.
 *   - The student edits an already-run cell: its prompt turns italic and its
 *     tooltip says "edited since this run".
 *   - `stats.ipynb`: an R notebook, highlighted as R from `doc.open.language`.
 *     A `doc.language` event then marks its kernel language unknown, and the
 *     notebook falls back to Python highlighting.
 *
 * The bundle is self-consistent (hash chain, seal), but it is synthetic: its
 * key is not course-signed, so validation reports trust findings. That is
 * expected and has nothing to do with the replay.
 *
 * `cell.execute` and `doc.language` come from requests 6 and 9; until those
 * merge, this branch's log-core does not type them, and they are written here
 * as plain payloads in the shape those PRs pin.
 */

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, ipynbSourceView, IPYNB_SOURCE_V1, sha256Hex } from '@provenance/log-core';
import type { NotebookCell } from '@provenance/log-core';
import {
  buildTestBundle,
  type EventSpec,
} from '@provenance/analysis-core/test-support/build-test-bundle.js';

const BASE_MS = Date.parse('2026-11-30T14:00:00.000Z');

type Pos = { line: number; character: number };

/** One notebook being edited: its view text and the events that produced it. */
class NotebookSession {
  view: string;
  readonly path: string;
  readonly out: EventSpec[];
  readonly clock: { t: number };
  // Plain fields, not constructor parameter properties: this runs under
  // `--experimental-strip-types`, which only erases types.
  constructor(
    path: string,
    cells: NotebookCell[],
    out: EventSpec[],
    clock: { t: number },
    language: string,
  ) {
    this.path = path;
    this.out = out;
    this.clock = clock;
    this.view = ipynbSourceView(cells);
    this.emit('doc.open', {
      path,
      sha256: sha256Hex(this.view),
      line_count: this.view.split('\n').length,
      content: this.view,
      view: IPYNB_SOURCE_V1,
      language,
    });
  }

  emit(kind: string, data: Record<string, unknown>, gapMs = 0): void {
    this.clock.t += gapMs;
    this.out.push({
      kind,
      data,
      t: this.clock.t,
      wall: new Date(BASE_MS + this.clock.t).toISOString(),
    });
  }

  pos(offset: number): Pos {
    const before = this.view.slice(0, offset).split('\n');
    return { line: before.length - 1, character: (before[before.length - 1] as string).length };
  }

  /** Offset just after the end of a cell's source (before its final "\n"). */
  endOfCell(id: string): number {
    const header = this.view.indexOf(`] id=${id}\n`);
    const next = this.view.indexOf('\n# %% [', header + 1);
    return next === -1 ? this.view.length - 1 : next;
  }

  /** Offset of a cell's header line. */
  headerOf(id: string): number {
    return this.view.lastIndexOf('# %% [', this.view.indexOf(`] id=${id}\n`));
  }

  sourceOf(id: string): string {
    const start = this.view.indexOf('\n', this.view.indexOf(`] id=${id}\n`)) + 1;
    return this.view.slice(start, this.endOfCell(id));
  }

  private caret(offset: number, gapMs: number): void {
    const p = this.pos(offset);
    this.emit(
      'selection.change',
      { path: this.path, range: { start: p, end: p }, was_selection: false },
      gapMs,
    );
  }

  /** Type `text` one character at a time at `offset`. */
  type(offset: number, text: string, msPerChar = 180): number {
    for (const ch of text) {
      const p = this.pos(offset);
      this.view = this.view.slice(0, offset) + ch + this.view.slice(offset);
      this.emit(
        'doc.change',
        { path: this.path, deltas: [{ range: { start: p, end: p }, text: ch }], source: 'typed' },
        ch === '\n' ? msPerChar * 3 : msPerChar,
      );
      offset += ch.length;
      this.caret(offset, 0);
    }
    return offset;
  }

  /** Replace [from, to) with `text` as one edit (a cell insert, a deletion). */
  replace(from: number, to: number, text: string, gapMs = 800): number {
    const range = { start: this.pos(from), end: this.pos(to) };
    this.view = this.view.slice(0, from) + text + this.view.slice(to);
    this.emit('doc.change', { path: this.path, deltas: [{ range, text }], source: 'typed' }, gapMs);
    this.caret(from + text.length, 0);
    return from + text.length;
  }

  paste(offset: number, text: string, gapMs = 2500): number {
    const p = this.pos(offset);
    this.view = this.view.slice(0, offset) + text + this.view.slice(offset);
    this.emit(
      'paste',
      {
        path: this.path,
        range: { start: p, end: p },
        length: text.length,
        sha256: sha256Hex(text),
        content: text,
      },
      gapMs,
    );
    this.caret(offset + text.length, 0);
    return offset + text.length;
  }

  run(
    id: string,
    count: number,
    result: { status: 'ok' } | { status: 'error'; error_name: string; evalue: string },
    stdout: string | null,
    gapMs = 1500,
  ): void {
    const outputs: Array<Record<string, unknown>> = [];
    if (stdout !== null) outputs.push({ output_type: 'stream', name: 'stdout', text: stdout });
    if (result.status === 'error') {
      outputs.push({
        output_type: 'error',
        ename: result.error_name,
        evalue: result.evalue,
        traceback: [`${result.error_name}: ${result.evalue}`],
      });
    }
    // The request 6 digest: the normalized output, JCS, sha256.
    const digests = outputs.map((o) => {
      const canonical = canonicalize(o);
      return {
        output_type: o.output_type,
        mime_types: [],
        bytes: new TextEncoder().encode(canonical).length,
        sha256: sha256Hex(canonical),
      };
    });
    const startedT = this.clock.t + gapMs;
    this.emit(
      'cell.execute',
      {
        path: this.path,
        cell_id: id,
        source_sha256: sha256Hex(this.sourceOf(id)),
        execution_count: count,
        started_t: startedT,
        status: result.status,
        ...(result.status === 'error' ? { error_name: result.error_name } : {}),
        outputs: digests,
        output_count: digests.length,
      },
      gapMs + 400,
    );
  }

  save(gapMs = 1000): void {
    this.emit('doc.save', { path: this.path, sha256: sha256Hex(this.view) }, gapMs);
  }
}

/** The scripted session, in order. Exported for `notebook-replay-demo.test.ts`. */
export function demoEvents(): EventSpec[] {
  const events: EventSpec[] = [];
  const clock = { t: 0 };

  const hw = new NotebookSession(
    'hw3.ipynb',
    [
      {
        id: 'q1-md',
        cell_type: 'markdown',
        source: '## Question 1\nCompute the **mean** of `data`.',
      },
      {
        id: 'setup',
        cell_type: 'code',
        source: 'import numpy as np\ndata = np.array([3, 1, 4, 1, 5, 9, 2, 6])',
      },
      { id: 'q1', cell_type: 'code', source: '' },
      {
        id: 'q2-md',
        cell_type: 'markdown',
        source: '## Question 2\nCount the students in each major, using SQL.',
      },
      { id: 'q2', cell_type: 'code', source: '' },
    ],
    events,
    clock,
    'python',
  );

  hw.run('setup', 1, { status: 'ok' }, null, 3000);
  let at = hw.endOfCell('q1');
  at = hw.type(at, 'mean = data.mean()\nprint(mean)');
  hw.run('q1', 2, { status: 'ok' }, '3.875\n');
  hw.save();

  // Question 2: pasted, with a cell magic the kernel has not loaded yet.
  at = hw.endOfCell('q2');
  hw.paste(
    at,
    '%%sql\nSELECT major, COUNT(*) AS n\nFROM students\nGROUP BY major\nORDER BY n DESC',
  );
  hw.run(
    'q2',
    3,
    { status: 'error', error_name: 'UsageError', evalue: 'Cell magic `%%sql` not found.' },
    null,
  );

  // Insert a cell above it, load the extension, run both.
  at = hw.replace(hw.headerOf('q2'), hw.headerOf('q2'), '# %% [code] id=load-sql\n\n', 4000);
  hw.type(at - 1, '%load_ext sql');
  hw.run('load-sql', 4, { status: 'ok' }, null);
  hw.run('q2', 5, { status: 'ok' }, null, 1200);

  // Edit question 1 after running it: its run is now stale.
  const printAt = hw.view.indexOf('print(mean)') + 'print('.length;
  hw.replace(printAt, printAt + 'mean'.length, '', 5000);
  hw.type(printAt, 'round(mean, 2)');
  hw.save();

  // An R notebook, then a kernel whose language the recorder cannot tell.
  const stats = new NotebookSession(
    'stats.ipynb',
    [
      { id: 'r-md', cell_type: 'markdown', source: '### Same question, in R' },
      { id: 'r1', cell_type: 'code', source: 'data <- c(3, 1, 4, 1, 5, 9, 2, 6)' },
    ],
    events,
    clock,
    'R',
  );
  at = stats.endOfCell('r1');
  at = stats.type(at, '\nprint(mean(data))  # 3.875');
  stats.run('r1', 1, { status: 'ok' }, '[1] 3.875\n');
  stats.emit('doc.language', { path: 'stats.ipynb', language: null }, 6000);
  stats.save();

  return events;
}

async function main(): Promise<void> {
  const outPath = process.argv[2];
  if (outPath === undefined) {
    console.error('usage: node --experimental-strip-types tools/notebook-replay-demo.ts <out.zip>');
    process.exit(2);
  }
  const built = await buildTestBundle({
    assignmentId: 'hw3',
    semester: 'demo',
    sessions: [
      {
        events: demoEvents(),
        walls: [new Date(BASE_MS).toISOString()],
      },
    ],
  });
  writeFileSync(outPath, new Uint8Array(await built.blob.arrayBuffer()));
  console.log(`wrote ${outPath}`);
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntryPoint) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
