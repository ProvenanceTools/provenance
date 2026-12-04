/**
 * NotebookMount — the replay pane for a Jupyter notebook (request 5).
 *
 * Shown instead of `MonacoMount` (and its gutter / caret / follow / hover
 * overlays) when the active path's `doc.open` declares the `ipynb-source-v1`
 * view and the reconstructed text parses as one. It draws the same evidence
 * the Monaco pane draws, cut into cells, with JupyterLab's own notebook
 * rendering, plus each code cell's latest recorded run.
 *
 * JupyterLab is loaded with a dynamic import on first mount, so its ~600 KB
 * (gzipped) chunk is only fetched when a notebook is actually replayed.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ParsedNotebookCell } from '@provenance/log-core';
import type { FileReplayState } from '@provenance/analysis-core/index/reconstruct-file-provenance.js';
import type { IndexedEvent } from '@provenance/analysis-core/index/event-index.js';
import { hoverContentFor, runsFromProvenance } from './replay-decoration-utils.js';
import type { ReplaySelection } from './cursor-position.js';
import {
  cellRunsAt,
  lineStarts,
  notebookFrame,
  notebookLanguageAt,
  viewOffset,
  type CellPos,
} from './notebook-replay.js';
import type { NotebookReplayWidget } from './notebook-widget.js';

type NotebookMountProps = {
  filePath: string;
  /** The parsed view of `fileState.content` (see `notebookCellsFor`). */
  cells: readonly ParsedNotebookCell[];
  fileState: FileReplayState | null;
  events: readonly IndexedEvent[];
  currentGlobalIdx: number;
  /** The student's caret in view coordinates, or null to draw none. */
  selection: ReplaySelection | null;
  /** Scroll to keep the caret in view (the single pane, or the lane owning the caret). */
  follow: boolean;
  /** Attribution tooltips (the single pane only, as with Monaco). */
  hover: boolean;
  className?: string;
};

export function NotebookMount({
  filePath,
  cells,
  fileState,
  events,
  currentGlobalIdx,
  selection,
  follow,
  hover,
  className,
}: NotebookMountProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [widget, setWidget] = useState<NotebookReplayWidget | null>(null);
  const [failed, setFailed] = useState(false);

  const notebookLanguage = useMemo(
    () => notebookLanguageAt(events, currentGlobalIdx, filePath),
    [events, currentGlobalIdx, filePath],
  );
  const cellRuns = useMemo(
    () => cellRunsAt(events, currentGlobalIdx, filePath),
    [events, currentGlobalIdx, filePath],
  );
  const runs = useMemo(
    () => (fileState !== null ? runsFromProvenance(fileState) : []),
    [fileState],
  );
  const frame = useMemo(
    () => notebookFrame({ cells, runs, selection, notebookLanguage, cellRuns }),
    [cells, runs, selection, notebookLanguage, cellRuns],
  );

  // The hover callback outlives renders inside the widget, so it reads the
  // latest frame's inputs through a ref.
  const hoverInputs = useRef({ cells, fileState, events, starts: [] as number[], hover });
  const starts = useMemo(() => lineStarts(fileState?.content ?? ''), [fileState]);
  hoverInputs.current = { cells, fileState, events, starts, hover };

  // A LAYOUT effect so the cleanup runs before React removes the host from the
  // document: Lumino refuses to detach a widget whose node is already gone.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    let cancelled = false;
    let mounted: NotebookReplayWidget | null = null;
    const hoverAt = (cellIndex: number, pos: CellPos): string | null => {
      const h = hoverInputs.current;
      if (!h.hover || h.fileState === null) return null;
      const offset = viewOffset(h.cells, h.starts, cellIndex, pos);
      return offset === null ? null : hoverContentFor(offset, h.fileState, h.events);
    };
    import('./notebook-widget.js')
      .then(({ NotebookReplayWidget }) => {
        if (cancelled) return;
        mounted = new NotebookReplayWidget(host, hoverAt, false);
        setWidget(mounted);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      mounted?.dispose();
      setWidget(null);
    };
  }, []);

  useEffect(() => {
    if (widget === null) return;
    widget.setFollow(follow);
    widget.render(frame);
  }, [widget, frame, follow]);

  return (
    <div
      className={`relative overflow-hidden bg-white ${className ?? ''}`}
      data-testid="notebook-mount"
    >
      <div ref={hostRef} className="h-full w-full overflow-auto" data-testid="notebook-host" />
      {widget === null && (
        <div
          className="absolute inset-0 flex items-center justify-center bg-muted/30"
          data-testid="notebook-skeleton"
          role="status"
          aria-label="Loading notebook..."
        >
          <span className="text-sm text-muted-foreground animate-pulse">
            {failed ? 'The notebook viewer failed to load.' : 'Loading notebook…'}
          </span>
        </div>
      )}
    </div>
  );
}
