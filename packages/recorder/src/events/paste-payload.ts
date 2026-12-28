/**
 * Paste payload builder — PRD §4.2 paste row + §4.3.
 *
 * Stores full pasted text up to MAX_INLINE_BYTES inline; for larger pastes
 * stores a hash + head/tail truncation. The length is the UTF-8 byte length from
 * TextEncoder (handles multi-byte codepoints correctly). Not Node's Buffer: the
 * JupyterLab recorder imports this file into a browser.
 *
 * The caps live in inline-content-limits.ts, shared with external-change-content.ts
 * and doc-events.ts; they are re-exported here so existing importers (and the
 * tests that pin the boundary) keep working.
 *
 * A `paste` event is NOT duplicated by a `doc.change`, so whatever is dropped
 * here is dropped from reconstruction and from the paste heuristics for good.
 *
 * @noble/hashes is in the approved dependency list (CLAUDE.md boundary).
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { MAX_INLINE_BYTES, HEAD_TAIL_BYTES } from './inline-content-limits.js';

export { MAX_INLINE_BYTES, HEAD_TAIL_BYTES };

export type PastePayloadFields = {
  length: number;
  sha256: string;
  /** Full text inline if <= MAX_INLINE_BYTES bytes. */
  content?: string;
  /** Head of text if > MAX_INLINE_BYTES. First HEAD_TAIL_BYTES chars. */
  content_head?: string;
  /** Tail of text if > MAX_INLINE_BYTES. Last HEAD_TAIL_BYTES chars. */
  content_tail?: string;
};

/**
 * Build the paste payload fields for a pasted string.
 *
 * length: UTF-8 byte length (TextEncoder, not string.length).
 * sha256: hex sha256 of the text (64-char lowercase hex string).
 * content: set when length <= MAX_INLINE_BYTES.
 * content_head / content_tail: set when length > MAX_INLINE_BYTES.
 *   Uses character slices (not byte slices) to avoid splitting multi-byte codepoints.
 *
 * The size cap is the ONLY thing that suppresses content. There was briefly a
 * `policy.capture.inline_content` knob that stripped the snippet at any size;
 * it was removed because `internal_move` reads paste content to DOWNGRADE a
 * `large_paste` flag, so stripping it made the system more likely to falsely
 * accuse a student relocating their own code (program spec §4).
 */
export function buildPastePayload(text: string): PastePayloadFields {
  const bytes = new TextEncoder().encode(text);
  const byteLength = bytes.length;
  const hashHex = bytesToHex(sha256(bytes));

  if (byteLength <= MAX_INLINE_BYTES) {
    return {
      length: byteLength,
      sha256: hashHex,
      content: text,
    };
  }

  return {
    length: byteLength,
    sha256: hashHex,
    content_head: text.slice(0, HEAD_TAIL_BYTES),
    content_tail: text.slice(-HEAD_TAIL_BYTES),
  };
}
