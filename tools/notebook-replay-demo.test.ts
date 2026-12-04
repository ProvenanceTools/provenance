/**
 * The notebook replay demo must stay a faithful recording: replaying its
 * edits the way the analyzer does reproduces each notebook's view, every save
 * hash matches the view at that point, the view always parses back into
 * cells, and every run's `source_sha256` is the hash of that cell's source
 * when it ran.
 */

import { describe, it, expect } from 'vitest';
import { parseIpynbSourceView, sha256Hex } from '@provenance/log-core';
import { applyDocChange, applyPaste } from '@provenance/analysis-core/index/reconstruct-file.js';
import { demoEvents } from './notebook-replay-demo.ts';

describe('notebook replay demo', () => {
  const events = demoEvents();

  it('replays to valid views, with matching saves and run hashes', () => {
    const views = new Map<string, string>();
    let saves = 0;
    let runs = 0;
    for (const e of events) {
      const path = e.data.path as string;
      if (e.kind === 'doc.open') {
        expect(e.data.view).toBe('ipynb-source-v1');
        views.set(path, e.data.content as string);
      } else if (e.kind === 'doc.change') {
        views.set(path, applyDocChange(views.get(path) ?? '', e.data));
      } else if (e.kind === 'paste') {
        const r = applyPaste(views.get(path) ?? '', e.data);
        expect(r.applied).toBe(true);
        views.set(path, r.content);
      }
      const view = views.get(path);
      if (view === undefined) continue;
      const parsed = parseIpynbSourceView(view);
      expect(parsed.ok).toBe(true);
      if (e.kind === 'doc.save') {
        saves++;
        expect(e.data.sha256).toBe(sha256Hex(view));
      }
      if (e.kind === 'cell.execute' && parsed.ok) {
        runs++;
        const cell = parsed.value.find((c) => c.id === e.data.cell_id);
        expect(cell).toBeDefined();
        expect(e.data.source_sha256).toBe(sha256Hex(cell?.source ?? ''));
      }
    }
    expect(saves).toBe(3);
    expect(runs).toBe(6);
    expect([...views.keys()]).toEqual(['hw3.ipynb', 'stats.ipynb']);
  });

  it('times are monotonic', () => {
    const ts = events.map((e) => e.t ?? 0);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
  });
});
