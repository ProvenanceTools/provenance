/**
 * ReplayView.notebook.test.tsx — the notebook replay switch (request 5).
 *
 * A path whose `doc.open` declares the `ipynb-source-v1` view, and whose
 * reconstructed text parses as one, replays in `NotebookMount`; anything else
 * stays on Monaco. The scaffolding below is ReplayView.test.tsx's, with the
 * JupyterLab widget replaced by a stub.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ipynbSourceView } from '@provenance/log-core';
import { ReplayView } from './ReplayView.js';
import type { EventIndex, IndexedEvent } from '@provenance/analysis-core/index/event-index.js';
import type { EventKind } from '@provenance/log-core';
import type { BundleContextValue } from '../../context/BundleContext.js';

vi.mock('./notebook-widget.js', () => ({
  NotebookReplayWidget: class {
    setFollow() {}
    render() {}
    dispose() {}
  },
}));

// ---------------------------------------------------------------------------
// Mock Monaco so lazy import resolves immediately in jsdom.
//
// The mock invokes `onMount` with a fake editor so the headless side-effect
// drivers (GutterDecorations, CursorMarker, FollowCursor, LineHoverProvider)
// actually run. `fakeEditorCalls` exposes the spies to the tests below.
// ---------------------------------------------------------------------------
const fakeEditorCalls = {
  reveal: vi.fn(),
  deltaDecorations: vi.fn((_old: string[], next: unknown[]) => next.map((_, i) => `id-${i}`)),
};

vi.mock('@monaco-editor/react', () => ({
  default: ({
    value,
    onMount,
  }: {
    value: string;
    onMount?: (editor: unknown, monaco: unknown) => void;
  }) => {
    const editor = {
      deltaDecorations: fakeEditorCalls.deltaDecorations,
      revealPositionInCenterIfOutsideViewport: fakeEditorCalls.reveal,
      getModel: () => null,
    };
    const monaco = {
      languages: { registerHoverProvider: () => ({ dispose: () => {} }) },
    };
    // Mount callback fires once, like the real editor.
    const mounted = React.useRef(false);
    React.useEffect(() => {
      if (mounted.current) return;
      mounted.current = true;
      onMount?.(editor, monaco);
      // Mount-only, matching the real @monaco-editor/react contract.
    }, []);
    return <div data-testid="monaco-editor" data-value={value} />;
  },
}));

// ---------------------------------------------------------------------------
// Minimal index builder
// ---------------------------------------------------------------------------

function buildIndex(events: IndexedEvent[]): EventIndex {
  const bySeq = new Map<string, IndexedEvent>();
  const byKind = new Map<EventKind, IndexedEvent[]>();
  const byFile = new Map<string, IndexedEvent[]>();
  const bySessionId = new Map<string, IndexedEvent[]>();
  const ordered = [...events].sort((a, b) => a.globalIdx - b.globalIdx);
  for (const e of ordered) {
    bySeq.set(`${e.sessionId}:${e.seq}`, e);
    const kl = byKind.get(e.kind) ?? [];
    kl.push(e);
    byKind.set(e.kind, kl);
    if (e.file) {
      const fl = byFile.get(e.file) ?? [];
      fl.push(e);
      byFile.set(e.file, fl);
    }
    const sl = bySessionId.get(e.sessionId) ?? [];
    sl.push(e);
    bySessionId.set(e.sessionId, sl);
  }
  return { bySeq, byKind, byFile, bySessionId, ordered };
}

// ---------------------------------------------------------------------------
// Test wrapper that mocks useBundle() at the module level.
// We mock the BundleContext module so useBundle() returns a controlled value.
// ---------------------------------------------------------------------------

// We use vi.mock to intercept useBundle at the module boundary.
const mockIndex = { current: null as EventIndex | null };

vi.mock('../../context/BundleContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../context/BundleContext.js')>();
  return {
    ...actual,
    useBundle: (): BundleContextValue => ({
      bundles: [],
      selectedBundleId: null,
      selectBundle: vi.fn(),
      indicesByBundle: new Map(),
      validationReportByBundle: new Map(),
      flagsByBundle: new Map(),
      index: mockIndex.current,
      validationReport: null,
      flags: [],
      crossFlags: [],
      crossScopeExclusions: [],
      status: mockIndex.current !== null ? ('loaded' as const) : ('idle' as const),
      loadingStage: null,
      loadError: null,
      partialLoadErrors: [],
      loadBundleFile: vi.fn(),
      loadBundleFiles: vi.fn(),
      pendingScopes: null,
      beginLoad: async () => {},
      chooseScopes: async () => {},
      cancelChoice: () => {},
      clearBundle: vi.fn(),
    }),
  };
});

// ---------------------------------------------------------------------------
// Render helper
// ---------------------------------------------------------------------------

function renderReplayView(sessionId: string, search = '') {
  const path = `/local/replay/${sessionId}${search}`;
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/local/replay/:sessionId" element={<ReplayView />} />
        <Route path="/local/overview" element={<div data-testid="overview-view">Overview</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

function docOpen(globalIdx: number, path: string, extra: Record<string, unknown>): IndexedEvent {
  return {
    sessionId: 'sess1',
    seq: globalIdx,
    globalIdx,
    wall: '2026-01-01T00:00:00.000Z',
    t: globalIdx * 100,
    kind: 'doc.open',
    payload: { path, sha256: '', line_count: 1, ...extra },
    file: path,
  };
}

const VIEW = ipynbSourceView([{ id: 'a', cell_type: 'code', source: 'x = 1' }]);

describe('ReplayView notebook paths', () => {
  beforeEach(() => {
    mockIndex.current = null;
  });

  it('replays a notebook view in NotebookMount, not Monaco', async () => {
    mockIndex.current = buildIndex([
      docOpen(0, 'hw.ipynb', { content: VIEW, view: 'ipynb-source-v1' }),
    ]);
    renderReplayView('sess1', '?event=0');
    await waitFor(() => expect(screen.getByTestId('notebook-mount')).toBeDefined());
    expect(screen.queryByTestId('monaco-editor')).toBeNull();
  });

  it('falls back to Monaco when the reconstructed text is not a view', async () => {
    mockIndex.current = buildIndex([
      docOpen(0, 'hw.ipynb', { content: 'not a view\n', view: 'ipynb-source-v1' }),
    ]);
    renderReplayView('sess1', '?event=0');
    await waitFor(() => expect(screen.getByTestId('monaco-editor')).toBeDefined());
    expect(screen.queryByTestId('notebook-mount')).toBeNull();
  });

  it('an .ipynb path recorded without the view (its raw bytes) stays on Monaco', async () => {
    mockIndex.current = buildIndex([docOpen(0, 'hw.ipynb', { content: VIEW })]);
    renderReplayView('sess1', '?event=0');
    await waitFor(() => expect(screen.getByTestId('monaco-editor')).toBeDefined());
    expect(screen.queryByTestId('notebook-mount')).toBeNull();
  });
});
