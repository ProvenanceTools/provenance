/**
 * `notebook-view-parse.json` must be checkable from the file alone: every case
 * reparses to its recorded result, and every successful case projects back to
 * its view byte for byte.
 */

import { describe, it, expect } from 'vitest';
import { ipynbSourceView, parseIpynbSourceView } from '@provenance/log-core';
import type { ParsedNotebookCell } from '@provenance/log-core';
import { buildNotebookViewParseVectors } from './export-conformance-vectors.ts';

type Case = { name: string; view: string; cells?: ParsedNotebookCell[]; error?: string };

const vectors = JSON.parse(JSON.stringify(buildNotebookViewParseVectors())) as { cases: Case[] };

describe('notebook-view-parse.json', () => {
  it.each(vectors.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const r = parseIpynbSourceView(c.view);
    expect(r).toEqual(c.cells ? { ok: true, value: c.cells } : { ok: false, error: c.error });
    if (c.cells) expect(ipynbSourceView(c.cells)).toBe(c.view);
  });

  it('covers both outcomes', () => {
    expect(vectors.cases.some((c) => c.cells)).toBe(true);
    expect(vectors.cases.some((c) => c.error)).toBe(true);
  });
});
