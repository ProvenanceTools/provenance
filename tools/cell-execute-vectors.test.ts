/**
 * The exported `cell-execute.json` must be checkable from the file alone: every
 * case carries its inputs next to its expected results, and recomputing the
 * results from those inputs reproduces them.
 *
 * Regression: the `capped` case once spread its digest result over its inputs,
 * so `outputs` held the 32 digests and the 40 inputs were lost. A port could
 * only check it by rebuilding the inputs from this exporter's source.
 */

import { describe, it, expect } from 'vitest';
import {
  cellOutputDigest,
  cellOutputDigests,
  CELL_EXECUTE_MAX_OUTPUTS,
} from '@provenance/log-core';
import { buildCellExecuteVectors } from './export-conformance-vectors.ts';

type Vectors = {
  max_outputs: number;
  digests: Array<{ output: unknown; digest?: unknown; error?: string }>;
  capped: { inputs: unknown[]; outputs: unknown[]; output_count: number };
};

const vectors = JSON.parse(JSON.stringify(buildCellExecuteVectors())) as Vectors;

describe('cell-execute.json', () => {
  it('capped keeps its 40 inputs beside the 32 digests', () => {
    expect(vectors.capped.inputs).toHaveLength(40);
    expect(vectors.capped.outputs).toHaveLength(CELL_EXECUTE_MAX_OUTPUTS);
    expect(vectors.capped.output_count).toBe(40);
  });

  it('capped recomputes from its own inputs', () => {
    const r = cellOutputDigests(vectors.capped.inputs);
    expect(r).toEqual({
      ok: true,
      value: { outputs: vectors.capped.outputs, output_count: vectors.capped.output_count },
    });
  });

  it('every digest case recomputes from its own output', () => {
    for (const c of vectors.digests) {
      const r = cellOutputDigest(c.output);
      expect(r).toEqual(r.ok ? { ok: true, value: c.digest } : { ok: false, error: c.error });
    }
  });

  it('records the cap', () => {
    expect(vectors.max_outputs).toBe(CELL_EXECUTE_MAX_OUTPUTS);
  });
});
