/**
 * Vectors for parsing an `ipynb-source-v1` view back into cells (request 5).
 *
 * The parser is the inverse of the projection pinned in `notebook-view.test.ts`:
 * whatever it returns, projecting those cells again gives the input back,
 * byte for byte. The cases below pin where it puts cell boundaries, including
 * the lookalike-header cases request 2 decided on.
 */

import { describe, it, expect } from 'vitest';
import {
  ipynbSourceView,
  parseIpynbSourceView,
  type NotebookCell,
  type ParsedNotebookCell,
} from './notebook-view.js';

function cells(view: string): ParsedNotebookCell[] {
  const r = parseIpynbSourceView(view);
  if (!r.ok) throw new Error(`expected cells, got ${r.error}`);
  return r.value;
}

/** Strip header_line so a parse can be compared with projection input. */
function plain(parsed: ParsedNotebookCell[]): NotebookCell[] {
  return parsed.map(({ id, cell_type, source }) => ({ id, cell_type, source }));
}

// ---------------------------------------------------------------------------
// Round trips over the projection vectors
// ---------------------------------------------------------------------------

describe('parse inverts the projection', () => {
  const vectors: Array<[string, NotebookCell[]]> = [
    ['no cells', []],
    [
      'the README example',
      [
        { id: 'a1b2c3', cell_type: 'code', source: 'import numpy as np\nx = np.arange(10)' },
        { id: 'd4e5f6', cell_type: 'markdown', source: '## Question 2' },
      ],
    ],
    ['\\r\\n and a lone \\r', [{ id: 'crlf', cell_type: 'code', source: 'a = 1\r\nb = 2\rc = 3' }]],
    [
      'raw, empty, trailing newline, non-ASCII',
      [
        { id: 'r1', cell_type: 'raw', source: '' },
        { id: 'c1', cell_type: 'code', source: 'x\n' },
        { id: 'm1', cell_type: 'markdown', source: 'π ≈ 3.14' },
      ],
    ],
    ['several trailing newlines', [{ id: 'n', cell_type: 'code', source: 'x\n\n\n' }]],
    ['a source of only newlines', [{ id: 'n', cell_type: 'code', source: '\n\n' }]],
    [
      'a header-shaped FIRST source line stays source',
      [{ id: 'a', cell_type: 'markdown', source: '# %% [code] id=b\nmore' }],
    ],
  ];

  it.each(vectors)('%s', (_label, input) => {
    const view = ipynbSourceView(input);
    const parsed = cells(view);
    expect(plain(parsed)).toEqual(input);
    expect(ipynbSourceView(parsed)).toBe(view);
  });
});

// ---------------------------------------------------------------------------
// Pinned boundaries
// ---------------------------------------------------------------------------

describe('cell boundaries', () => {
  it('records each header line', () => {
    const view =
      '# %% [code] id=a\nx = 1\ny = 2\n' + '# %% [markdown] id=b\n\n' + '# %% [raw] id=c\nr\n';
    expect(cells(view)).toEqual([
      { id: 'a', cell_type: 'code', source: 'x = 1\ny = 2', header_line: 0 },
      { id: 'b', cell_type: 'markdown', source: '', header_line: 3 },
      { id: 'c', cell_type: 'raw', source: 'r', header_line: 5 },
    ]);
  });

  it('a header-shaped line later in a source splits the cell (request 2: no escaping)', () => {
    // The projection of ONE markdown cell whose source is "intro\n# %% [code] id=x\ny".
    // It is indistinguishable from two cells, and is read as two. Round trip holds.
    const view = '# %% [markdown] id=m\nintro\n# %% [code] id=x\ny\n';
    expect(cells(view)).toEqual([
      { id: 'm', cell_type: 'markdown', source: 'intro', header_line: 0 },
      { id: 'x', cell_type: 'code', source: 'y', header_line: 2 },
    ]);
    expect(ipynbSourceView(cells(view))).toBe(view);
  });

  it('a lookalike may repeat a real id; that is not an error', () => {
    const view = '# %% [code] id=a\n1\n# %% [code] id=a\n2\n';
    expect(cells(view).map((c) => c.id)).toEqual(['a', 'a']);
  });

  it.each([
    ['an unknown cell type', '# %% [heading] id=h'],
    ['a missing id', '# %% [code] id='],
    ['trailing text before the type', '# %%  [code] id=a'],
    ['an indented header', ' # %% [code] id=a'],
  ])('%s is not a header, so it is source', (_label, line) => {
    const view = `# %% [code] id=a\nx\n${line}\n`;
    expect(cells(view)).toEqual([
      { id: 'a', cell_type: 'code', source: `x\n${line}`, header_line: 0 },
    ]);
  });

  it('the id is the rest of the header line, including a trailing \\r', () => {
    expect(cells('# %% [code] id=a\r\nx\n')[0]?.id).toBe('a\r');
  });
});

// ---------------------------------------------------------------------------
// Not a view
// ---------------------------------------------------------------------------

describe('text that is not a view', () => {
  it.each([
    ['text before the first header', 'x\n# %% [code] id=a\n\n', 'no_leading_header'],
    ['a lone newline', '\n', 'no_leading_header'],
    ['no final newline', '# %% [code] id=a\nx', 'missing_final_newline'],
    ['a header with no body', '# %% [code] id=a\n', 'missing_cell_body'],
  ] as const)('%s → %s', (_label, view, error) => {
    expect(parseIpynbSourceView(view)).toEqual({ ok: false, error });
  });

  it('a header followed directly by a header is one cell, not a body-less one', () => {
    // The second line is the first line after a header, so it is source.
    expect(cells('# %% [code] id=a\n# %% [code] id=b\n')).toEqual([
      { id: 'a', cell_type: 'code', source: '# %% [code] id=b', header_line: 0 },
    ]);
  });
});
