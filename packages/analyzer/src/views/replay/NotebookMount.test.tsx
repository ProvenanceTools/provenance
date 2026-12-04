/**
 * NotebookMount.test.tsx — the React side of the notebook replay.
 *
 * JupyterLab itself is replaced by a fake `NotebookReplayWidget`: these tests
 * pin what the mount hands the widget (frames, follow, hover) and its
 * lifecycle, not JupyterLab's rendering, which the headless-browser check in
 * the PR covers.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { ipynbSourceView, parseIpynbSourceView } from '@provenance/log-core';
import type { EventKind, ParsedNotebookCell } from '@provenance/log-core';
import type { IndexedEvent } from '@provenance/analysis-core/index/event-index.js';
import type { FileReplayState } from '@provenance/analysis-core/index/reconstruct-file-provenance.js';
import { NotebookMount } from './NotebookMount.js';
import type { NotebookFrame } from './notebook-replay.js';
import type { NotebookHover } from './notebook-widget.js';

const fake = vi.hoisted(() => ({
  frames: [] as unknown[],
  follow: [] as boolean[],
  hover: null as unknown,
  constructed: 0,
  disposed: 0,
}));

vi.mock('./notebook-widget.js', () => ({
  NotebookReplayWidget: class {
    constructor(host: HTMLElement, hover: unknown) {
      fake.constructed++;
      fake.hover = hover;
      host.setAttribute('data-widget', 'mounted');
    }
    setFollow(f: boolean) {
      fake.follow.push(f);
    }
    render(frame: unknown) {
      fake.frames.push(frame);
    }
    dispose() {
      fake.disposed++;
    }
  },
}));

const PATH = 'hw.ipynb';
const VIEW = ipynbSourceView([
  { id: 'a', cell_type: 'code', source: 'x = 1' },
  { id: 'b', cell_type: 'markdown', source: '# T' },
]);
const CELLS = (() => {
  const r = parseIpynbSourceView(VIEW);
  if (!r.ok) throw new Error(r.error);
  return r.value as ParsedNotebookCell[];
})();

function ev(globalIdx: number, kind: string, payload: Record<string, unknown>): IndexedEvent {
  return {
    sessionId: 's1',
    seq: globalIdx,
    globalIdx,
    wall: '2026-01-01T00:00:00.000Z',
    t: globalIdx * 100,
    kind: kind as EventKind,
    payload,
    file: PATH,
  };
}

const EVENTS = [
  ev(0, 'doc.open', { path: PATH, view: 'ipynb-source-v1', content: VIEW, language: 'python' }),
  ev(1, 'paste', { path: PATH }),
  ev(2, 'cell.execute', {
    path: PATH,
    cell_id: 'a',
    execution_count: 7,
    status: 'ok',
    output_count: 0,
  }),
];

/** "x" (view offset 17) pasted at globalIdx 1; everything else preexisting. */
function fileState(): FileReplayState {
  const provenance = new Uint32Array(VIEW.length);
  const xAt = VIEW.indexOf('x = 1');
  provenance[xAt] = 1;
  return {
    content: VIEW,
    provenance,
    kindByGlobalIdx: new Map([
      [0, 'preexisting'],
      [1, 'paste'],
    ]),
    hashBySaveSeq: new Map(),
  };
}

function lastFrame(): NotebookFrame {
  return fake.frames[fake.frames.length - 1] as NotebookFrame;
}

function mount(props: Partial<Parameters<typeof NotebookMount>[0]> = {}) {
  return render(
    <NotebookMount
      filePath={PATH}
      cells={CELLS}
      fileState={fileState()}
      events={EVENTS}
      currentGlobalIdx={2}
      selection={{
        range: { start: { line: 1, character: 1 }, end: { line: 1, character: 1 } },
        wasSelection: false,
      }}
      follow
      hover
      {...props}
    />,
  );
}

describe('NotebookMount', () => {
  beforeEach(() => {
    fake.frames = [];
    fake.follow = [];
    fake.hover = null;
    fake.constructed = 0;
    fake.disposed = 0;
  });

  it('shows a skeleton until the widget chunk loads, then renders a frame', async () => {
    mount();
    expect(screen.getByTestId('notebook-skeleton')).toBeDefined();
    await waitFor(() => expect(fake.frames.length).toBeGreaterThan(0));
    expect(screen.queryByTestId('notebook-skeleton')).toBeNull();
    expect(screen.getByTestId('notebook-host').getAttribute('data-widget')).toBe('mounted');
  });

  it('hands the widget cells, marks, caret and runs in cell coordinates', async () => {
    mount();
    await waitFor(() => expect(fake.frames.length).toBeGreaterThan(0));
    const f = lastFrame();
    expect(f.cells.map((c) => c.id)).toEqual(['a', 'b']);
    expect(f.cells[0]?.marks).toEqual([
      { kind: 'paste', from: { line: 0, ch: 0 }, to: { line: 0, ch: 1 } },
    ]);
    expect(f.caretCell).toBe(0);
    expect(f.cells[0]?.caret).toEqual({ line: 0, ch: 1 });
    expect(f.cells[0]?.run?.executionCount).toBe(7);
    expect(fake.follow[fake.follow.length - 1]).toBe(true);
  });

  it('runs are as of the playhead', async () => {
    mount({ currentGlobalIdx: 1 });
    await waitFor(() => expect(fake.frames.length).toBeGreaterThan(0));
    expect(lastFrame().cells[0]?.run).toBeNull();
  });

  it('hover attributes a cell position to the event that wrote it, only when enabled', async () => {
    const { unmount } = mount();
    await waitFor(() => expect(fake.hover).not.toBeNull());
    const hover = fake.hover as NotebookHover;
    expect(hover(0, { line: 0, ch: 0 })).toBe('Last modified at t=100ms, kind=paste, seq=#1');
    expect(hover(0, { line: 0, ch: 2 })).toBe('Last modified at t=0ms, kind=preexisting, seq=#0');
    unmount();

    fake.hover = null;
    mount({ hover: false });
    await waitFor(() => expect(fake.hover).not.toBeNull());
    expect((fake.hover as NotebookHover)(0, { line: 0, ch: 0 })).toBeNull();
  });

  it('disposes the widget on unmount', async () => {
    const { unmount } = mount();
    await waitFor(() => expect(fake.constructed).toBe(1));
    unmount();
    expect(fake.disposed).toBe(1);
  });
});
