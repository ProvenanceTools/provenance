/**
 * Check 8 for files recorded as a notebook text view (`DocOpenPayload.view`).
 *
 * A notebook's bytes change whenever a cell runs, so a path recorded under
 * `ipynb-source-v1` is compared by the VIEW sha of what was submitted, while the
 * tamper sub-check stays a raw-bytes check against the signed manifest. Every
 * case that cannot be evaluated is `unknown`, never `mismatch`.
 */

import { describe, it, expect } from 'vitest';
import { ipynbSourceViewOf, sha256Hex } from '@provenance/log-core';
import type { BundleManifest, HashedEnvelope, SlogMeta } from '@provenance/log-core';
import {
  computeSubmittedShas,
  computeSubmittedViewShas,
  submittedFileVerdicts,
  verifySubmittedCode,
} from './verify-submitted-code.js';
import { runValidation } from './run-validation.js';
import type { Bundle, ParsedSession, SubmissionFile } from '../loader/types.js';

// ---------------------------------------------------------------------------
// Notebooks
// ---------------------------------------------------------------------------

function notebookBytes(source: string, outputs: unknown[] = []): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        {
          cell_type: 'code',
          id: 'c1',
          metadata: {},
          source,
          outputs,
          execution_count: outputs.length > 0 ? 1 : null,
        },
      ],
    }),
  );
}

function viewSha(bytes: Uint8Array): string {
  const r = ipynbSourceViewOf(bytes);
  if (!r.ok) throw new Error(r.error);
  return r.value.sha256;
}

/** Saved before the cell ran: no outputs. */
const SAVED = notebookBytes('print(1)');
/** The same notebook after a run: same sources, different bytes. */
const RAN = notebookBytes('print(1)', [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }]);
/** A later edit the recorder never saw. */
const EDITED = notebookBytes('print(2)');

const VIEW_SAVED = viewSha(SAVED);
const VIEW_EDITED = viewSha(EDITED);

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

let seq = 0;

function event(kind: string, data: Record<string, unknown>): HashedEnvelope {
  const s = seq++;
  return {
    seq: s,
    t: s * 1000,
    wall: `2026-01-01T00:${String(s).padStart(2, '0')}:00.000Z`,
    kind: kind as HashedEnvelope['kind'],
    data,
    prev_hash: 'prev'.padEnd(64, '0'),
    hash: 'hash'.padEnd(64, '0'),
  } as unknown as HashedEnvelope;
}

const openView = (path: string, sha: string, view: unknown = 'ipynb-source-v1') =>
  event('doc.open', { path, sha256: sha, line_count: 2, view });
const openBytes = (path: string, sha: string) =>
  event('doc.open', { path, sha256: sha, line_count: 1 });
const save = (path: string, sha: string) => event('doc.save', { path, sha256: sha });

type FileInput = {
  path: string;
  /** The manifest's raw sha256; defaults to the sha of `bytes`. */
  sha256?: string;
  /** Omit to model a stored, source-stripped bundle. */
  bytes?: Uint8Array;
  /** Raw sha of the bytes that were submitted; required when `bytes` is omitted. */
  rawSha?: string;
  provisional?: true;
};

function makeBundle(files: FileInput[], events: () => HashedEnvelope[]): Bundle {
  seq = 0;
  const all = [
    event('session.start', {
      format_version: '1.0',
      session_id: 's1',
      prev_session_id: null,
      assignment: { id: 'hw1', semester: 'sp26' },
      manifest_sig: 'sig',
      machine_id: 'machine',
      host: { editor: 'jupyterlab', version: '4.5.0', platform: 'linux' },
      recorder: { version: '0.0.1', extension_id: 'provjup' },
      session_pubkey: 'pk',
    }),
    ...events(),
  ];
  const meta: SlogMeta = {
    format_version: '1.0',
    session_id: 's1',
    session_pubkey: 'pk',
    encrypted_session_privkey: {
      algorithm: 'xchacha20-poly1305-hkdf-sha256-v1',
      nonce: 'ab'.repeat(12),
      ciphertext: 'cd'.repeat(48),
      salt: 'ef'.repeat(16),
      info: 'provenance-session-v1',
    },
    checkpoints: [],
  };
  const session: ParsedSession = {
    sessionId: 's1',
    events: all,
    meta,
    slogSha256: 'a'.repeat(64),
    slogSha256Lf: null,
    tornTail: null,
    metaSha256: 'b'.repeat(64),
    firstEvent: all[0] as ParsedSession['firstEvent'],
  };

  const submissionFiles = new Map<string, SubmissionFile>();
  for (const f of files) {
    const raw = f.bytes !== undefined ? sha256Hex(f.bytes) : f.rawSha!;
    const manifestSha = f.sha256 ?? raw;
    submissionFiles.set(f.path, {
      status: 'present',
      sha256: manifestSha,
      role: 'reviewed',
      hashOk: f.bytes !== undefined && raw === manifestSha,
      ...(f.bytes !== undefined ? { bytes: f.bytes, submittedSha256: raw } : {}),
      ...(f.provisional === true ? { provisional: true as const } : {}),
    });
  }
  const manifest: BundleManifest = {
    format_version: '1.1',
    assignment_id: 'hw1',
    semester: 'sp26',
    extension_hash: 'a'.repeat(64),
    sessions: [
      {
        session_id: 's1',
        prev_session_id: null,
        slog_sha256: 'x'.repeat(64),
        meta_sha256: 'y'.repeat(64),
      },
    ],
    submission_files: files.map((f) => ({
      path: f.path,
      status: 'present' as const,
      sha256: submissionFiles.get(f.path)!.sha256,
    })),
  };
  return {
    id: 'nb-bundle',
    droppedArtifacts: [],
    manifest,
    manifestSigHex: 'sig'.padEnd(128, '0'),
    sessions: [session],
    sourceFilename: 'nb.zip',
    loadedAt: '2026-01-01T00:00:00.000Z',
    submissionFiles,
  };
}

function only(bundle: Bundle, opts: Parameters<typeof submittedFileVerdicts>[1]) {
  const verdicts = submittedFileVerdicts(bundle, opts);
  expect(verdicts).toHaveLength(1);
  return verdicts[0]!;
}

const NB = 'hw1.ipynb';

// ---------------------------------------------------------------------------
// Bytes present (ingest)
// ---------------------------------------------------------------------------

describe('Check 8 — notebook view, bytes present', () => {
  it('matches by view sha even though the bytes changed when the cell ran', () => {
    const bundle = makeBundle([{ path: NB, bytes: RAN }], () => [
      openView(NB, VIEW_SAVED),
      save(NB, VIEW_SAVED),
    ]);
    const v = only(bundle, { chainIntact: true });
    expect(v.verdict).toBe('match');
    expect(v.submittedSha).toBe(VIEW_SAVED);
    expect(v.recordedSha).toBe(VIEW_SAVED);
    expect(v.detail).toContain('ipynb-source-v1');
    expect(verifySubmittedCode(bundle, { chainIntact: true }).status).toBe('pass');
  });

  it('reports a mismatch when the submitted cell sources differ from the last recorded view', () => {
    const bundle = makeBundle([{ path: NB, bytes: EDITED }], () => [
      openView(NB, VIEW_SAVED),
      save(NB, VIEW_SAVED),
    ]);
    const v = only(bundle, { chainIntact: true });
    expect(v.verdict).toBe('mismatch');
    expect(v.submittedSha).toBe(VIEW_EDITED);
    expect(verifySubmittedCode(bundle, { chainIntact: true }).status).toBe('fail');
  });

  it('keeps the raw-bytes tamper sub-check: bytes that disagree with a classic manifest fail', () => {
    // The view matches the recording, but the bytes are not what the seal signed.
    const bundle = makeBundle([{ path: NB, bytes: RAN, sha256: sha256Hex(SAVED) }], () => [
      openView(NB, VIEW_SAVED),
    ]);
    const v = only(bundle, { chainIntact: true });
    expect(v.verdict).toBe('mismatch');
    expect(v.detail).toContain('tampered bundle');
  });

  it('a provisional seal with an earlier raw sha is not tampering: the view decides', () => {
    const bundle = makeBundle(
      [{ path: NB, bytes: RAN, sha256: sha256Hex(SAVED), provisional: true }],
      () => [openView(NB, VIEW_SAVED), save(NB, VIEW_SAVED)],
    );
    const v = only(bundle, { chainIntact: true });
    expect(v.verdict).toBe('match');
    expect(v.detail).not.toContain('provisional rolling seal');
  });

  it('a provisional seal does not soften a view mismatch', () => {
    const bundle = makeBundle(
      [{ path: NB, bytes: EDITED, sha256: sha256Hex(SAVED), provisional: true }],
      () => [openView(NB, VIEW_SAVED), save(NB, VIEW_SAVED)],
    );
    expect(only(bundle, { chainIntact: true }).verdict).toBe('mismatch');
  });

  it('defers to the chain gate like any other file', () => {
    const bundle = makeBundle([{ path: NB, bytes: EDITED }], () => [openView(NB, VIEW_SAVED)]);
    expect(only(bundle, { chainIntact: false }).verdict).toBe('unknown');
  });

  it.each([
    ['not nbformat JSON', new TextEncoder().encode('{"cells": ['), 'not valid nbformat JSON'],
    [
      'a cell without an id',
      new TextEncoder().encode(
        JSON.stringify({ cells: [{ cell_type: 'code', source: 'x', outputs: [] }] }),
      ),
      'has no id',
    ],
  ])('a submitted notebook that is %s is unknown, not a mismatch', (_label, bytes, reason) => {
    const bundle = makeBundle([{ path: NB, bytes }], () => [openView(NB, VIEW_SAVED)]);
    const v = only(bundle, { chainIntact: true });
    expect(v.verdict).toBe('unknown');
    expect(v.submittedSha).toBeNull();
    expect(v.detail).toContain(reason);
    expect(verifySubmittedCode(bundle, { chainIntact: true }).status).toBe('skipped');
  });

  it('a path opened both with and without a view is unknown', () => {
    const bundle = makeBundle([{ path: NB, bytes: SAVED }], () => [
      openBytes(NB, sha256Hex(SAVED)),
      openView(NB, VIEW_SAVED),
    ]);
    const v = only(bundle, { chainIntact: true });
    expect(v.verdict).toBe('unknown');
    expect(v.detail).toContain('no single recorded representation');
  });

  it('a view this analyzer cannot compute is unknown', () => {
    const bundle = makeBundle([{ path: NB, bytes: SAVED }], () => [
      openView(NB, VIEW_SAVED, 'ipynb-source-v9'),
    ]);
    const v = only(bundle, { chainIntact: true });
    expect(v.verdict).toBe('unknown');
    expect(v.detail).toContain('ipynb-source-v9');
  });

  it('a non-string view is unknown, not treated as bytes', () => {
    const bundle = makeBundle([{ path: NB, bytes: SAVED }], () => [openView(NB, VIEW_SAVED, 7)]);
    expect(only(bundle, { chainIntact: true }).verdict).toBe('unknown');
  });

  it('leaves files recorded as bytes on the unchanged raw comparison', () => {
    const py = new TextEncoder().encode('print(1)\n');
    const bundle = makeBundle(
      [
        { path: NB, bytes: RAN },
        { path: 'util.py', bytes: py },
      ],
      () => [openView(NB, VIEW_SAVED), openBytes('util.py', sha256Hex(py))],
    );
    const verdicts = submittedFileVerdicts(bundle, { chainIntact: true });
    const util = verdicts.find((v) => v.path === 'util.py')!;
    expect(util.verdict).toBe('match');
    expect(util.submittedSha).toBe(sha256Hex(py));
    expect(util.detail).not.toContain('ipynb-source-v1');
  });
});

// ---------------------------------------------------------------------------
// Source stripped (re-runs on the stored bundle)
// ---------------------------------------------------------------------------

describe('Check 8 — notebook view, source stripped', () => {
  const stripped = (extra: Partial<FileInput> = {}) =>
    makeBundle([{ path: NB, rawSha: sha256Hex(RAN), ...extra }], () => [
      openView(NB, VIEW_SAVED),
      save(NB, VIEW_SAVED),
    ]);

  it('the persisted view sha reproduces a match', () => {
    const v = only(stripped(), { chainIntact: true, submittedViewShas: { [NB]: VIEW_SAVED } });
    expect(v.verdict).toBe('match');
  });

  it('the persisted view sha reproduces a mismatch', () => {
    const v = only(stripped(), { chainIntact: true, submittedViewShas: { [NB]: VIEW_EDITED } });
    expect(v.verdict).toBe('mismatch');
  });

  it('without a persisted view sha the file is unknown, never compared by the raw manifest sha', () => {
    const v = only(stripped(), { chainIntact: true });
    expect(v.verdict).toBe('unknown');
    expect(v.detail).toContain('not retained');
  });

  it('a malformed persisted view sha is ignored (unknown)', () => {
    const v = only(stripped(), { chainIntact: true, submittedViewShas: { [NB]: 'NOT-A-SHA' } });
    expect(v.verdict).toBe('unknown');
  });

  it('a persisted RAW sha still drives the tamper sub-check', () => {
    const v = only(stripped({ sha256: sha256Hex(SAVED) }), {
      chainIntact: true,
      submittedShas: { [NB]: sha256Hex(RAN) },
      submittedViewShas: { [NB]: VIEW_SAVED },
    });
    expect(v.verdict).toBe('mismatch');
    expect(v.detail).toContain('tampered bundle');
  });

  it('reaches the ingest verdict when both records are persisted', () => {
    const ingest = makeBundle([{ path: NB, bytes: EDITED }], () => [openView(NB, VIEW_SAVED)]);
    const atIngest = only(ingest, { chainIntact: true });
    const stored = makeBundle([{ path: NB, rawSha: sha256Hex(EDITED) }], () => [
      openView(NB, VIEW_SAVED),
    ]);
    const reRun = only(stored, {
      chainIntact: true,
      submittedShas: computeSubmittedShas(ingest),
      submittedViewShas: computeSubmittedViewShas(ingest),
    });
    expect(reRun).toEqual(atIngest);
  });
});

// ---------------------------------------------------------------------------
// computeSubmittedViewShas
// ---------------------------------------------------------------------------

describe('computeSubmittedViewShas', () => {
  it('records the view sha of view paths with bytes, and nothing else', () => {
    const py = new TextEncoder().encode('x = 1\n');
    const broken = new TextEncoder().encode('not json');
    const bundle = makeBundle(
      [
        { path: NB, bytes: RAN },
        { path: 'broken.ipynb', bytes: broken },
        { path: 'stripped.ipynb', rawSha: 'c'.repeat(64) },
        { path: 'util.py', bytes: py },
      ],
      () => [
        openView(NB, VIEW_SAVED),
        openView('broken.ipynb', VIEW_SAVED),
        openView('stripped.ipynb', VIEW_SAVED),
        openBytes('util.py', sha256Hex(py)),
      ],
    );
    expect(computeSubmittedViewShas(bundle)).toEqual({ [NB]: VIEW_SAVED });
  });

  it('is empty for a bundle with no notebook views', () => {
    const py = new TextEncoder().encode('x = 1\n');
    const bundle = makeBundle([{ path: 'util.py', bytes: py }], () => [
      openBytes('util.py', sha256Hex(py)),
    ]);
    expect(computeSubmittedViewShas(bundle)).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// runValidation plumbing
// ---------------------------------------------------------------------------

describe('runValidation passes submittedViewShas to check 8', () => {
  it('a stripped notebook passes check 8 only when the view shas are supplied', async () => {
    const bundle = makeBundle([{ path: NB, rawSha: sha256Hex(RAN) }], () => [
      openView(NB, VIEW_SAVED),
    ]);
    const check8 = async (opts: Parameters<typeof runValidation>[1]) =>
      (await runValidation(bundle, opts)).checks.find((c) => c.id === 'submitted_code_match')!;

    // The fixture's chain is not real, so check 3 fails and check 8 skips on the
    // chain gate either way. What matters is that the option reaches check 8:
    // without it, the reason is the missing view sha.
    const without = await check8({});
    const withShas = await check8({ submittedViewShas: { [NB]: VIEW_SAVED } });
    expect(without.detail).toContain('not retained');
    expect(withShas.detail).not.toContain('not retained');
  });
});
