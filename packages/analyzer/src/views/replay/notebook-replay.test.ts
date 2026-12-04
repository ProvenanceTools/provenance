/**
 * Tests for notebook-replay.ts — the pure half of the notebook replay.
 */

import { describe, it, expect } from 'vitest';
import { ipynbSourceView, parseIpynbSourceView, sha256Hex } from '@provenance/log-core';
import type { EventKind, ParsedNotebookCell, Range } from '@provenance/log-core';
import type { IndexedEvent } from '@provenance/analysis-core/index/event-index.js';
import {
  cellAt,
  cellLanguage,
  cellRunsAt,
  describeRun,
  isNotebookPath,
  lineStarts,
  marksByCell,
  notebookCellsOf,
  notebookFrame,
  notebookLanguageAt,
  viewOffset,
} from './notebook-replay.js';

let _g = 0;
function ev(kind: string, payload: Record<string, unknown>, indexed = true): IndexedEvent {
  const globalIdx = _g++;
  const path = payload.path;
  return {
    sessionId: 's1',
    seq: globalIdx,
    globalIdx,
    wall: '2026-01-01T00:00:00.000Z',
    t: globalIdx * 100,
    // Notebook kinds from requests 6 and 9 are not in this branch's EventKind.
    kind: kind as EventKind,
    payload,
    ...(indexed && typeof path === 'string' ? { file: path } : {}),
  };
}

const NB = 'hw.ipynb';
const open = (extra: Record<string, unknown> = {}) =>
  ev('doc.open', { path: NB, view: 'ipynb-source-v1', ...extra });

function parsed(view: string): ParsedNotebookCell[] {
  const r = parseIpynbSourceView(view);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

// Three cells: lines 0-2 (a), 3-4 (b), 5-7 (c).
const VIEW = ipynbSourceView([
  { id: 'a', cell_type: 'code', source: 'x = 1\ny = 2' },
  { id: 'b', cell_type: 'markdown', source: '# Title' },
  { id: 'c', cell_type: 'code', source: 'print(x)\n' },
]);
const CELLS = parsed(VIEW);

describe('isNotebookPath / notebookCellsOf', () => {
  it('needs a doc.open declaring the view', () => {
    _g = 0;
    const events = [ev('doc.open', { path: 'a.py' }), open()];
    expect(isNotebookPath(events, NB)).toBe(true);
    expect(isNotebookPath(events, 'a.py')).toBe(false);
  });

  it('returns cells for a view, null for unparseable text', () => {
    expect(notebookCellsOf(VIEW)).toEqual(CELLS);
    expect(notebookCellsOf('not a view')).toBeNull();
  });
});

describe('notebookLanguageAt', () => {
  it('follows doc.open language then doc.language, as of the playhead', () => {
    _g = 0;
    const events = [
      open({ language: 'R' }),
      ev('doc.language', { path: NB, language: 'julia' }, false),
      ev('doc.language', { path: NB, language: null }, false),
    ];
    expect(notebookLanguageAt(events, 0, NB)).toBe('R');
    expect(notebookLanguageAt(events, 1, NB)).toBe('julia');
    // Unknown falls back to Python.
    expect(notebookLanguageAt(events, 2, NB)).toBe('python');
  });

  it('defaults to Python when nothing was recorded', () => {
    _g = 0;
    expect(notebookLanguageAt([open()], 0, NB)).toBe('python');
  });

  it('ignores other paths', () => {
    _g = 0;
    const events = [
      open({ language: 'R' }),
      ev('doc.language', { path: 'b.ipynb', language: 'julia' }),
    ];
    expect(notebookLanguageAt(events, 1, NB)).toBe('R');
  });
});

describe('cellLanguage', () => {
  it.each([
    ['x = 1', 'python', { by: 'name', value: 'python' }],
    ['%%sql\nSELECT 1', 'python', { by: 'name', value: 'sql' }],
    ['%%bash\nls', 'python', { by: 'name', value: 'shell' }],
    ['%%HTML\n<b>', 'python', { by: 'name', value: 'html' }],
    ['%%script bash\nls', 'python', { by: 'name', value: 'shell' }],
    ['%%script /usr/bin/ruby\nputs 1', 'python', { by: 'name', value: 'ruby' }],
    ['%%writefile app.js\nlet a', 'python', { by: 'filename', value: 'app.js' }],
    ['%%timeit\nx = 1', 'python', { by: 'name', value: 'python' }],
    ['%%writefile\nx', 'python', { by: 'name', value: 'python' }],
    ['%%sql\nSELECT 1', 'R', { by: 'name', value: 'R' }],
    [' %%sql\nSELECT 1', 'python', { by: 'name', value: 'python' }],
  ] as const)('%j in %s', (source, nbLang, expected) => {
    expect(cellLanguage(source, nbLang)).toEqual(expected);
  });
});

describe('cellRunsAt', () => {
  const run = (cell_id: string, n: number | null, extra: Record<string, unknown> = {}) =>
    ev(
      'cell.execute',
      {
        path: NB,
        cell_id,
        execution_count: n,
        status: 'ok',
        output_count: 1,
        source_sha256: 'h',
        ...extra,
      },
      false,
    );

  it('keeps the latest run per cell, up to the playhead', () => {
    _g = 0;
    const events = [open(), run('a', 1), run('a', 2, { status: 'error', error_name: 'E' })];
    expect(cellRunsAt(events, 1, NB).get('a')?.executionCount).toBe(1);
    expect(cellRunsAt(events, 2, NB).get('a')).toEqual({
      globalIdx: 2,
      executionCount: 2,
      status: 'error',
      errorName: 'E',
      outputCount: 1,
      sourceSha256: 'h',
    });
  });

  it('a cell.outputs_clear removes the named cells only', () => {
    _g = 0;
    const events = [
      run('a', 1),
      run('c', 2),
      ev('cell.outputs_clear', { path: NB, cell_ids: ['a'] }, false),
    ];
    const runs = cellRunsAt(events, 2, NB);
    expect([...runs.keys()]).toEqual(['c']);
  });

  it('ignores other notebooks', () => {
    _g = 0;
    expect(cellRunsAt([ev('cell.execute', { path: 'x.ipynb', cell_id: 'a' })], 0, NB).size).toBe(0);
  });
});

describe('describeRun', () => {
  it('summarizes count, status, outputs and staleness', () => {
    const base = { globalIdx: 0, sourceSha256: '' } as const;
    expect(describeRun({ ...base, executionCount: 3, status: 'ok', outputCount: 1 }, false)).toBe(
      'run [3] · ok · 1 output',
    );
    expect(
      describeRun(
        { ...base, executionCount: null, status: 'error', errorName: 'KeyError', outputCount: 2 },
        true,
      ),
    ).toBe('run · error KeyError · 2 outputs · edited since this run');
  });
});

describe('cellAt', () => {
  it('maps source lines into their cell', () => {
    expect(cellAt(CELLS, { line: 2, ch: 3 })).toEqual({ cellIndex: 0, pos: { line: 1, ch: 3 } });
    expect(cellAt(CELLS, { line: 4, ch: 7 })).toEqual({ cellIndex: 1, pos: { line: 0, ch: 7 } });
    // Trailing empty line of cell c (its source ends in "\n").
    expect(cellAt(CELLS, { line: 7, ch: 0 })).toEqual({ cellIndex: 2, pos: { line: 1, ch: 0 } });
  });

  it('a header line maps to the start of its cell', () => {
    expect(cellAt(CELLS, { line: 3, ch: 5 })).toEqual({ cellIndex: 1, pos: { line: 0, ch: 0 } });
  });

  it('clamps past the end of a line or of the view', () => {
    expect(cellAt(CELLS, { line: 1, ch: 99 })).toEqual({ cellIndex: 0, pos: { line: 0, ch: 5 } });
    expect(cellAt(CELLS, { line: 8, ch: 0 })).toEqual({ cellIndex: 2, pos: { line: 1, ch: 0 } });
  });

  it('null without cells', () => {
    expect(cellAt([], { line: 0, ch: 0 })).toBeNull();
  });
});

describe('marksByCell', () => {
  it('moves a run inside one cell into cell coordinates', () => {
    // "y = 2" on view line 2 (1-based 3), columns 1..6.
    const runs = [
      {
        kind: 'paste' as const,
        startLineNumber: 3,
        startColumn: 1,
        endLineNumber: 3,
        endColumn: 6,
      },
    ];
    expect(marksByCell(runs, CELLS)).toEqual([
      [{ kind: 'paste', from: { line: 1, ch: 0 }, to: { line: 1, ch: 5 } }],
      [],
      [],
    ]);
  });

  it('splits a run across cells and drops the header lines', () => {
    // From "y" in cell a through "print" in cell c.
    const runs = [
      {
        kind: 'external_change' as const,
        startLineNumber: 3,
        startColumn: 1,
        endLineNumber: 7,
        endColumn: 6,
      },
    ];
    expect(marksByCell(runs, CELLS)).toEqual([
      [{ kind: 'external_change', from: { line: 1, ch: 0 }, to: { line: 1, ch: 5 } }],
      [{ kind: 'external_change', from: { line: 0, ch: 0 }, to: { line: 0, ch: 7 } }],
      [{ kind: 'external_change', from: { line: 0, ch: 0 }, to: { line: 0, ch: 5 } }],
    ]);
  });

  it('a run only on a header line marks nothing', () => {
    const runs = [
      {
        kind: 'paste' as const,
        startLineNumber: 4,
        startColumn: 1,
        endLineNumber: 4,
        endColumn: 10,
      },
    ];
    expect(marksByCell(runs, CELLS)).toEqual([[], [], []]);
  });
});

describe('lineStarts / viewOffset', () => {
  it('finds the view offset of a cell position', () => {
    const starts = lineStarts(VIEW);
    const off = viewOffset(CELLS, starts, 0, { line: 1, ch: 2 });
    expect(VIEW.slice(off ?? -1, (off ?? -1) + 3)).toBe('= 2');
    const off2 = viewOffset(CELLS, starts, 2, { line: 0, ch: 0 });
    expect(VIEW.slice(off2 ?? -1).startsWith('print(x)')).toBe(true);
    expect(viewOffset(CELLS, starts, 9, { line: 0, ch: 0 })).toBeNull();
  });
});

describe('notebookFrame', () => {
  const rng = (sl: number, sc: number, el: number, ec: number): Range => ({
    start: { line: sl, character: sc },
    end: { line: el, character: ec },
  });

  it('puts the caret and a same-cell selection in their cell', () => {
    const f = notebookFrame({
      cells: CELLS,
      runs: [],
      selection: { range: rng(1, 0, 2, 1), wasSelection: true },
      notebookLanguage: 'python',
      cellRuns: new Map(),
    });
    expect(f.caretCell).toBe(0);
    expect(f.cells[0]?.caret).toEqual({ line: 1, ch: 1 });
    expect(f.cells[0]?.selection).toEqual({ from: { line: 0, ch: 0 }, to: { line: 1, ch: 1 } });
    expect(f.cells[1]?.caret).toBeNull();
  });

  it('a selection across cells shows only the caret', () => {
    const f = notebookFrame({
      cells: CELLS,
      runs: [],
      selection: { range: rng(1, 0, 6, 2), wasSelection: true },
      notebookLanguage: 'python',
      cellRuns: new Map(),
    });
    expect(f.caretCell).toBe(2);
    expect(f.cells[2]?.caret).toEqual({ line: 0, ch: 2 });
    expect(f.cells[2]?.selection).toBeNull();
  });

  it('attaches runs to code cells and flags edits since the run', () => {
    const runs = new Map([
      [
        'a',
        {
          globalIdx: 0,
          executionCount: 1,
          status: 'ok' as const,
          outputCount: 0,
          sourceSha256: sha256Hex('x = 1\ny = 2'),
        },
      ],
      [
        'c',
        {
          globalIdx: 1,
          executionCount: 2,
          status: 'ok' as const,
          outputCount: 1,
          sourceSha256: sha256Hex('print(y)\n'),
        },
      ],
      [
        'b',
        {
          globalIdx: 2,
          executionCount: 3,
          status: 'ok' as const,
          outputCount: 0,
          sourceSha256: '',
        },
      ],
    ]);
    const f = notebookFrame({
      cells: CELLS,
      runs: [],
      selection: null,
      notebookLanguage: 'python',
      cellRuns: runs,
    });
    expect(f.caretCell).toBeNull();
    expect(f.cells.map((c) => [c.run?.executionCount ?? null, c.stale])).toEqual([
      [1, false],
      [null, false], // markdown cells have no runs
      [2, true],
    ]);
    expect(f.cells[1]?.language).toEqual({ by: 'name', value: 'markdown' });
  });
});
