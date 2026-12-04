/**
 * Format tests for a notebook's language (request 9, shape A): the optional
 * `DocOpenPayload.language` and the `doc.language` event on a kernel switch.
 *
 * The canonical strings below are pinned literals: three recorders must emit
 * these bytes, and a log recorded today must keep producing the same hashes.
 */

import { describe, it, expect } from 'vitest';
import { canonicalize } from './canonical.js';
import { chainEntry, GENESIS_PREV_HASH } from './hash-chain.js';
import { FLOOR_EVENT_KINDS, POLICY_GATED_EVENT_KINDS } from './policy.js';
import type { DocLanguagePayload, DocOpenPayload } from './events.js';

const SHA = 'a'.repeat(64);

describe('DocOpenPayload.language', () => {
  it('is optional: a doc.open without it canonicalizes exactly as before', () => {
    const plain: DocOpenPayload = { path: 'hw1.py', sha256: SHA, line_count: 3, content: 'x' };
    expect(canonicalize(plain)).toBe(
      `{"content":"x","line_count":3,"path":"hw1.py","sha256":"${SHA}"}`,
    );
  });

  it('sorts between content and line_count, recorded verbatim', () => {
    const nb: DocOpenPayload = {
      path: 'hw1.ipynb',
      sha256: SHA,
      line_count: 12,
      content: '{}',
      language: 'R',
    };
    expect(canonicalize(nb)).toBe(
      `{"content":"{}","language":"R","line_count":12,"path":"hw1.ipynb","sha256":"${SHA}"}`,
    );
  });
});

describe('doc.language', () => {
  it('is a floor event kind, not policy-gated', () => {
    expect(FLOOR_EVENT_KINDS).toContain('doc.language');
    expect(Object.keys(POLICY_GATED_EVENT_KINDS)).not.toContain('doc.language');
  });

  it('canonicalizes a kernel switch to a named language', () => {
    const data: DocLanguagePayload = { path: 'hw1.ipynb', language: 'julia' };
    expect(canonicalize(data)).toBe('{"language":"julia","path":"hw1.ipynb"}');
  });

  it('keeps an explicit null for a kernel that reports no language', () => {
    // null is "the new kernel names no language", a fact about the switch. It
    // must be emitted, not omitted, or ports would disagree on the bytes.
    const data: DocLanguagePayload = { path: 'hw1.ipynb', language: null };
    expect(canonicalize(data)).toBe('{"language":null,"path":"hw1.ipynb"}');
  });

  it('chains deterministically', () => {
    const envelope = {
      seq: 0,
      t: 0,
      wall: '2026-01-01T00:00:00.000Z',
      kind: 'doc.language',
      data: { path: 'hw1.ipynb', language: 'R' },
    } as const;
    expect(chainEntry(GENESIS_PREV_HASH, envelope).hash).toBe(
      chainEntry(GENESIS_PREV_HASH, envelope).hash,
    );
  });
});
