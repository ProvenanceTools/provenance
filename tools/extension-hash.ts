/**
 * Reference implementation of the BYTE-ORDER `extension_hash`, and the
 * conformance vectors exported from it (`extension-hash.json`).
 *
 * `extension_hash` fingerprints an installed recorder: SHA-256 over every file
 * of its distribution tree, in sorted order, each framed as
 *
 *   UTF-8(relative path) || 0x00 || file bytes
 *
 * with nothing between one file's bytes and the next file's path.
 *
 * The analyzer never recomputes it; it only checks the value a bundle reports
 * against `known-good-extension-hashes.json`. So the algorithm only has to
 * agree with itself, on the student's machine and in the release step that
 * publishes the allowlist entry. These vectors pin that for recorders that
 * implement it outside TypeScript (provjup computes it in Python).
 *
 * THE SORT. Relative paths use `/` as the separator on every platform and are
 * ordered by their UTF-8 BYTES (equivalently, by Unicode code point). That is
 * NOT JavaScript's default `.sort()`, which compares UTF-16 code units and
 * disagrees for characters above U+FFFF against U+E000–U+FFFF; the
 * `non_ascii_order` vector catches exactly that. Paths are hashed as given:
 * no Unicode normalization, no case folding.
 *
 * Not every recorder uses this order. The VS Code recorder sorts with
 * `localeCompare` and hashes its platform's separators
 * (`packages/recorder/src/commands/extension-hash.ts`); JetBrains and Neovim
 * have their own. Changing a released recorder's sort would change its released
 * hashes, so this is the order for NEW recorders, starting with provjup.
 *
 * Lives in `tools/` only: no monorepo runtime code computes this hash.
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

/** One file of a distribution tree: `/`-separated relative path and its bytes. */
export type TreeEntry = { path: string; bytes: Uint8Array };

const utf8 = new TextEncoder();

/** Compare two strings by their UTF-8 bytes. */
export function compareUtf8(a: string, b: string): number {
  const x = utf8.encode(a);
  const y = utf8.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    if (x[i] !== y[i]) return x[i]! - y[i]!;
  }
  return x.length - y.length;
}

/** The entries in hashing order. Does not mutate the input. */
export function sortForExtensionHash(entries: readonly TreeEntry[]): TreeEntry[] {
  return [...entries].sort((a, b) => compareUtf8(a.path, b.path));
}

/** The byte-order `extension_hash` of a tree, as 64 lowercase hex characters. */
export function extensionHashByteOrder(entries: readonly TreeEntry[]): string {
  const h = sha256.create();
  for (const e of sortForExtensionHash(entries)) {
    h.update(utf8.encode(e.path));
    h.update(new Uint8Array([0]));
    h.update(e.bytes);
  }
  return bytesToHex(h.digest());
}

// ---------------------------------------------------------------------------
// Vectors
// ---------------------------------------------------------------------------

const text = (s: string): Uint8Array => utf8.encode(s);

/**
 * Inputs are listed deliberately OUT of order, so an implementation that
 * forgets to sort, or sorts the wrong way, fails.
 */
const CASES: ReadonlyArray<{ name: string; note: string; entries: TreeEntry[] }> = [
  { name: 'empty', note: 'No files: the hash of zero bytes.', entries: [] },
  {
    name: 'single',
    note: 'One file: path, NUL, bytes.',
    entries: [{ path: 'extension.js', bytes: text('console.log(1);\n') }],
  },
  {
    name: 'ascii_order',
    note:
      "Capitals, '_', '-' and subfolders. Byte order puts '-' (0x2D) < '.' (0x2E) < " +
      "'/' (0x2F) < 'B' (0x42) < '_' (0x5F) < 'a' (0x61); a case-insensitive or " +
      'locale-aware sort does not.',
    entries: ['a.js', 'sub/x.js', 'B.js', 'a_b.js', 'sub-x.js', 'a/b.js', 'a-b.js'].map((p) => ({
      path: p,
      bytes: text(p),
    })),
  },
  {
    name: 'non_ascii_order',
    note:
      'UTF-8 byte order, not UTF-16: U+1F600 sorts after U+FF21 here, but before it ' +
      "under JavaScript's default sort.",
    entries: ['\u{1F600}.js', 'Ａ.js', 'é.js', 'z.js'].map((p) => ({
      path: p,
      bytes: text('x'),
    })),
  },
  {
    name: 'framing',
    note: 'An empty file and binary content containing NUL bytes.',
    entries: [
      { path: 'empty.txt', bytes: new Uint8Array() },
      { path: 'bin.dat', bytes: new Uint8Array([0x00, 0xff, 0x00, 0x0a]) },
    ],
  },
];

export type ExtensionHashVector = {
  name: string;
  note: string;
  /** In the (unsorted) order given to the implementation. */
  files: Array<{ path: string; content_hex: string }>;
  sorted_paths: string[];
  hash: string;
};

/** The `extension-hash.json` vector family. */
export function buildExtensionHashVectors(): {
  algorithm: string;
  vectors: ExtensionHashVector[];
} {
  return {
    algorithm:
      'sha256 over concat, for each file in ascending UTF-8 byte order of its ' +
      "'/'-separated relative path, of UTF-8(path) || 0x00 || file bytes",
    vectors: CASES.map((c) => ({
      name: c.name,
      note: c.note,
      files: c.entries.map((e) => ({ path: e.path, content_hex: bytesToHex(e.bytes) })),
      sorted_paths: sortForExtensionHash(c.entries).map((e) => e.path),
      hash: extensionHashByteOrder(c.entries),
    })),
  };
}
