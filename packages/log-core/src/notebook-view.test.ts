/**
 * Conformance vectors for the `ipynb-source-v1` notebook text view.
 *
 * Every view string and sha256 below is a pinned literal, computed
 * independently of this code (Python `hashlib` over the UTF-8 bytes). A
 * failure here means recorded notebook hashes would change: that is a format
 * change, not a test to update.
 */

import { describe, it, expect } from 'vitest';
import {
  IPYNB_SOURCE_V1,
  ipynbCellHeader,
  ipynbSourceView,
  ipynbSourceViewOf,
  notebookCells,
  type NotebookCell,
} from './notebook-view.js';

/** A minimal nbformat 4.5 document around the given cells. */
function notebook(cells: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells, ...extra });
}

function code(id: string, source: string | string[], extra: Record<string, unknown> = {}) {
  return {
    cell_type: 'code',
    id,
    metadata: {},
    source,
    outputs: [],
    execution_count: null,
    ...extra,
  };
}

function viewOf(text: string | Uint8Array): { view: string; sha256: string } {
  const r = ipynbSourceViewOf(text);
  if (!r.ok) throw new Error(`expected a view, got ${r.error}`);
  return r.value;
}

// ---------------------------------------------------------------------------
// Pinned vectors
// ---------------------------------------------------------------------------

describe('ipynb-source-v1 vectors', () => {
  it('has the id recorded in DocOpenPayload.view', () => {
    expect(IPYNB_SOURCE_V1).toBe('ipynb-source-v1');
  });

  it('a notebook with no cells has the empty view', () => {
    expect(viewOf(notebook([]))).toEqual({
      view: '',
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    });
  });

  it('the README example', () => {
    const nb = notebook([
      code('a1b2c3', ['import numpy as np\n', 'x = np.arange(10)']),
      { cell_type: 'markdown', id: 'd4e5f6', metadata: {}, source: ['## Question 2'] },
    ]);
    expect(viewOf(nb)).toEqual({
      view:
        '# %% [code] id=a1b2c3\nimport numpy as np\nx = np.arange(10)\n' +
        '# %% [markdown] id=d4e5f6\n## Question 2\n',
      sha256: '1aa935b5bff9198dbe8077ad895f0c0951b6efdb36e66b0cf8ceb0fccd866e1c',
    });
  });

  it('keeps \\r\\n and a lone \\r as ordinary characters (request 2)', () => {
    expect(viewOf(notebook([code('crlf', 'a = 1\r\nb = 2\rc = 3')]))).toEqual({
      view: '# %% [code] id=crlf\na = 1\r\nb = 2\rc = 3\n',
      sha256: '0541987453a8dc9842e1c07b85b6109b610b1dc0c56fc594b7d4707f50677317',
    });
  });

  it('raw cells, empty sources, trailing newlines, an unescaped lookalike header, non-ASCII', () => {
    const nb = notebook([
      { cell_type: 'raw', id: 'r1', metadata: {}, source: [] },
      code('c1', 'x\n'),
      { cell_type: 'markdown', id: 'm1', metadata: {}, source: '# %% [code] id=fake\nπ ≈ 3.14' },
    ]);
    expect(viewOf(nb)).toEqual({
      view:
        '# %% [raw] id=r1\n\n' +
        '# %% [code] id=c1\nx\n\n' +
        '# %% [markdown] id=m1\n# %% [code] id=fake\nπ ≈ 3.14\n',
      sha256: 'e916b169ccb39ff0fd06ff8cf8f42b16ed751ab05d928f964710c55419bb7012',
    });
  });
});

// ---------------------------------------------------------------------------
// What the view ignores
// ---------------------------------------------------------------------------

describe('what is excluded from the view', () => {
  it('running a cell (outputs, execution_count, metadata) does not change the view', () => {
    const before = notebook([code('c1', 'print(1)')]);
    const after = notebook(
      [
        code('c1', 'print(1)', {
          execution_count: 7,
          metadata: { collapsed: true },
          outputs: [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }],
        }),
      ],
      { metadata: { kernelspec: { name: 'python3' } } },
    );
    expect(viewOf(after)).toEqual(viewOf(before));
  });

  it('attachments do not change the view', () => {
    const plain = { cell_type: 'markdown', id: 'm', metadata: {}, source: 'hi' };
    const withAttachment = { ...plain, attachments: { 'a.png': { 'image/png': 'AAAA' } } };
    expect(viewOf(notebook([withAttachment]))).toEqual(viewOf(notebook([plain])));
  });

  it('a source line array and the same text as one string give the same view', () => {
    expect(viewOf(notebook([code('c', ['a\n', 'b'])]))).toEqual(
      viewOf(notebook([code('c', 'a\nb')])),
    );
  });

  it('cell order is significant', () => {
    const ab = notebook([code('a', '1'), code('b', '2')]);
    const ba = notebook([code('b', '2'), code('a', '1')]);
    expect(viewOf(ab).sha256).not.toBe(viewOf(ba).sha256);
  });
});

// ---------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------

describe('bytes input', () => {
  const nb = notebook([code('c', 'π')]);

  it('UTF-8 bytes give the same view as the decoded string', () => {
    expect(viewOf(new TextEncoder().encode(nb))).toEqual(viewOf(nb));
  });

  it('a UTF-8 byte-order mark is dropped', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(nb)]);
    expect(viewOf(bom)).toEqual(viewOf(nb));
  });

  it('invalid UTF-8 is not a notebook', () => {
    const bytes = new TextEncoder().encode(nb);
    const bad = new Uint8Array([...bytes.slice(0, 5), 0xff, ...bytes.slice(5)]);
    expect(ipynbSourceViewOf(bad)).toEqual({ ok: false, error: 'not_a_notebook' });
  });
});

// ---------------------------------------------------------------------------
// Notebooks with no view
// ---------------------------------------------------------------------------

describe('notebooks with no view', () => {
  it.each([
    ['invalid JSON', '{"cells": ['],
    ['a JSON scalar', '42'],
    ['JSON null', 'null'],
    ['no cells array', JSON.stringify({ nbformat: 4 })],
    ['a cell that is not an object', notebook(['x'])],
    ['a null cell', notebook([null])],
    ['an unknown cell_type', notebook([{ cell_type: 'heading', id: 'h', source: '' }])],
    ['a missing cell_type', notebook([{ id: 'h', source: '' }])],
    ['a missing source', notebook([{ cell_type: 'code', id: 'c' }])],
    ['a non-string source line', notebook([code('c', ['a', 1] as unknown as string[])])],
  ])('%s → not_a_notebook', (_label, text) => {
    expect(ipynbSourceViewOf(text)).toEqual({ ok: false, error: 'not_a_notebook' });
  });

  it.each([
    ['an absent id (nbformat < 4.5)', { cell_type: 'code', source: 'x' }],
    ['an empty id', code('', 'x')],
    ['a non-string id', { cell_type: 'code', id: 7, source: 'x' }],
  ])('%s → missing_cell_id', (_label, cell) => {
    expect(ipynbSourceViewOf(notebook([cell]))).toEqual({ ok: false, error: 'missing_cell_id' });
  });

  it('duplicate ids → duplicate_cell_id', () => {
    expect(ipynbSourceViewOf(notebook([code('a', '1'), code('a', '2')]))).toEqual({
      ok: false,
      error: 'duplicate_cell_id',
    });
  });

  it('a malformed later cell wins over an id problem earlier on (shape first)', () => {
    expect(ipynbSourceViewOf(notebook([code('', 'x'), { cell_type: 'nope', id: 'b' }]))).toEqual({
      ok: false,
      error: 'not_a_notebook',
    });
  });
});

// ---------------------------------------------------------------------------
// The building blocks the recorder uses directly
// ---------------------------------------------------------------------------

describe('ipynbSourceView / ipynbCellHeader / notebookCells', () => {
  const cells: NotebookCell[] = [
    { id: 'a1b2c3', cell_type: 'code', source: 'import numpy as np\nx = np.arange(10)' },
    { id: 'd4e5f6', cell_type: 'markdown', source: '## Question 2' },
  ];

  it('ipynbCellHeader is the header line with its newline', () => {
    expect(ipynbCellHeader({ id: 'x-1_Y', cell_type: 'raw' })).toBe('# %% [raw] id=x-1_Y\n');
  });

  it('ipynbSourceView over cells equals the view of the file', () => {
    const nb = notebook([code('a1b2c3', cells[0]!.source), { ...cells[1], metadata: {} }]);
    expect(ipynbSourceView(cells)).toBe(viewOf(nb).view);
  });

  it('notebookCells returns only id, cell_type and source', () => {
    const r = notebookCells(
      notebook([code('a1b2c3', ['import numpy as np\n', 'x = np.arange(10)'])]),
    );
    expect(r).toEqual({ ok: true, value: [cells[0]] });
  });
});
