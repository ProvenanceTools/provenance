/**
 * Conformance vectors for the `cell.execute` output digest (request 6).
 *
 * Every `bytes` and `sha256` below is a pinned literal computed independently of
 * this code (Python `json.dumps(sort_keys=True, separators=(',', ':'),
 * ensure_ascii=False)` + `hashlib`, over the normalized output). A failure here
 * means recorded digests would change: that is a format change, not a test to
 * update.
 */

import { describe, it, expect } from 'vitest';
import {
  CELL_EXECUTE_MAX_OUTPUTS,
  cellOutputDigest,
  cellOutputDigests,
  normalizeCellOutput,
} from './cell-execute.js';
import { canonicalize } from './canonical.js';
import { chainEntry, GENESIS_PREV_HASH, sha256Hex } from './hash-chain.js';
import { FLOOR_EVENT_KINDS, POLICY_GATED_EVENT_KINDS } from './policy.js';
import type { CellExecutePayload, CellOutputDigest } from './events.js';

function digest(output: unknown): CellOutputDigest {
  const r = cellOutputDigest(output);
  if (!r.ok) throw new Error(`expected a digest, got ${r.error}`);
  return r.value;
}

// ---------------------------------------------------------------------------
// Pinned vectors
// ---------------------------------------------------------------------------

describe('cell output digest vectors', () => {
  it('stream: text lines are joined', () => {
    expect(digest({ output_type: 'stream', name: 'stdout', text: ['1\n', '2\n'] })).toEqual({
      output_type: 'stream',
      mime_types: [],
      bytes: 56,
      sha256: '57bac70fc90cbd04eb05fad94901428cd6c7c5ca88985b22f07f90ee1ba1ce31',
    });
  });

  it('execute_result: execution_count and transient are dropped', () => {
    expect(
      digest({
        output_type: 'execute_result',
        execution_count: 7,
        data: { 'text/plain': ['4', '2'] },
        metadata: {},
        transient: { display_id: 'x' },
      }),
    ).toEqual({
      output_type: 'execute_result',
      mime_types: ['text/plain'],
      bytes: 73,
      sha256: '43ea13321197d754d786c0b31cebaa2190b063011c0924d22401c84d765aa2a4',
    });
  });

  it('display_data: a JSON MIME value stays an array; other MIME values are joined', () => {
    expect(
      digest({
        output_type: 'display_data',
        data: {
          'text/plain': ['<Figure>'],
          'image/png': ['iVBORw0KGgo=\n'],
          'application/json': ['a', 'b'],
        },
        metadata: { 'image/png': { width: 640 } },
      }),
    ).toEqual({
      output_type: 'display_data',
      mime_types: ['application/json', 'image/png', 'text/plain'],
      bytes: 160,
      sha256: 'a6bc4f3ce6c0b302c7c5e8695621fe530e72223efbfe0b23939646b2bb94c7a7',
    });
  });

  it('error: the traceback stays a list', () => {
    expect(
      digest({
        output_type: 'error',
        ename: 'ZeroDivisionError',
        evalue: 'division by zero',
        traceback: ['Traceback', 'ZeroDivisionError: division by zero'],
      }),
    ).toEqual({
      output_type: 'error',
      mime_types: [],
      bytes: 143,
      sha256: '1784aa6730b04c60a44c0c5fbf878e003679fb72eb705807cc7485591e3f79d4',
    });
  });

  it('non-ASCII text: bytes counts UTF-8, not UTF-16', () => {
    expect(digest({ output_type: 'stream', name: 'stdout', text: 'π ≈ 3.14\n' })).toEqual({
      output_type: 'stream',
      mime_types: [],
      bytes: 63,
      sha256: '8ef643bcb1b725389f16f4d52bee7f1ef0547cfe9eea791301bf7697c4d84378',
    });
  });

  it('source_sha256 is sha256 of the cell source as UTF-8', () => {
    expect(sha256Hex('import numpy as np\nx = 1')).toBe(
      'b53c6b69832daa742b2c7359d216e80bbd1f7a34c5e485d96c4f474e8278a325',
    );
  });
});

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

describe('normalizeCellOutput', () => {
  it('a re-run with the same result has the same digest', () => {
    const run = (n: number) => ({
      output_type: 'execute_result',
      execution_count: n,
      data: { 'text/plain': '42' },
      metadata: {},
    });
    expect(digest(run(1))).toEqual(digest(run(2)));
  });

  it('a changed result has a different digest', () => {
    const out = (v: string) => ({ output_type: 'stream', name: 'stdout', text: v });
    expect(digest(out('1\n')).sha256).not.toBe(digest(out('2\n')).sha256);
  });

  it('keeps execution_count on outputs other than execute_result', () => {
    const r = normalizeCellOutput({ output_type: 'display_data', execution_count: 3, data: {} });
    expect(r).toEqual({
      ok: true,
      value: { output_type: 'display_data', execution_count: 3, data: {} },
    });
  });

  it('treats application/*+json as JSON', () => {
    const r = normalizeCellOutput({
      output_type: 'display_data',
      data: { 'application/vnd.vegalite.v5+json': ['x', 'y'] },
    });
    expect(r.ok && r.value['data']).toEqual({ 'application/vnd.vegalite.v5+json': ['x', 'y'] });
  });

  it('keeps unknown keys and never mutates its input', () => {
    const input = { output_type: 'stream', name: 'stderr', text: ['a', 'b'], future: 1 };
    const snapshot = JSON.stringify(input);
    const r = normalizeCellOutput(input);
    expect(r).toEqual({
      ok: true,
      value: { output_type: 'stream', name: 'stderr', text: 'ab', future: 1 },
    });
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'stream'],
    ['no output_type', { name: 'stdout', text: 'x' }],
    ['a non-string output_type', { output_type: 1 }],
  ])('%s → not_an_output', (_label, output) => {
    expect(cellOutputDigest(output)).toEqual({ ok: false, error: 'not_an_output' });
  });
});

// ---------------------------------------------------------------------------
// The cap
// ---------------------------------------------------------------------------

describe('cellOutputDigests', () => {
  const out = (i: number) => ({ output_type: 'stream', name: 'stdout', text: `${i}\n` });

  it('caps at 32 and records the full count', () => {
    expect(CELL_EXECUTE_MAX_OUTPUTS).toBe(32);
    const r = cellOutputDigests(Array.from({ length: 40 }, (_, i) => out(i)));
    expect(r.ok && r.value.outputs.length).toBe(32);
    expect(r.ok && r.value.output_count).toBe(40);
    expect(r.ok && r.value.outputs[31]).toEqual(digest(out(31)));
  });

  it('no outputs', () => {
    expect(cellOutputDigests([])).toEqual({ ok: true, value: { outputs: [], output_count: 0 } });
  });

  it('fails on a malformed output', () => {
    expect(cellOutputDigests([out(0), 'x'])).toEqual({ ok: false, error: 'not_an_output' });
  });
});

// ---------------------------------------------------------------------------
// The event
// ---------------------------------------------------------------------------

describe('cell.execute and cell.outputs_clear', () => {
  it('are gated by policy.capture.cell_execute, not floor', () => {
    expect(POLICY_GATED_EVENT_KINDS['cell.execute']).toBe('cell_execute');
    expect(POLICY_GATED_EVENT_KINDS['cell.outputs_clear']).toBe('cell_execute');
    expect(FLOOR_EVENT_KINDS).not.toContain('cell.execute');
  });

  it('canonicalizes with JCS key order and chains deterministically', () => {
    const data: CellExecutePayload = {
      path: 'hw1.ipynb',
      cell_id: 'a1b2c3',
      source_sha256: 'b'.repeat(64),
      execution_count: 3,
      started_t: 1200,
      status: 'error',
      error_name: 'ZeroDivisionError',
      outputs: [],
      output_count: 0,
    };
    expect(canonicalize(data)).toBe(
      '{"cell_id":"a1b2c3","error_name":"ZeroDivisionError","execution_count":3,' +
        '"output_count":0,"outputs":[],"path":"hw1.ipynb","source_sha256":"' +
        'b'.repeat(64) +
        '","started_t":1200,"status":"error"}',
    );
    const envelope = {
      seq: 0,
      t: 1500,
      wall: '2026-01-01T00:00:00.000Z',
      kind: 'cell.execute',
      data,
    } as const;
    expect(chainEntry(GENESIS_PREV_HASH, envelope).hash).toBe(
      chainEntry(GENESIS_PREV_HASH, envelope).hash,
    );
  });
});
