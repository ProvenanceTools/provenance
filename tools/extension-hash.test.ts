/**
 * The byte-order extension_hash vectors. Every expected value is a pinned
 * literal computed independently (Python: `sorted(key=path.encode('utf-8'))`
 * and `hashlib.sha256`), so these tests check the reference implementation
 * rather than restating it.
 */

import { describe, it, expect } from 'vitest';
import { hexToBytes } from '@noble/hashes/utils.js';
import {
  buildExtensionHashVectors,
  compareUtf8,
  extensionHashByteOrder,
} from './extension-hash.ts';

const PINNED: Record<string, { sorted: string[]; hash: string }> = {
  empty: {
    sorted: [],
    hash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  },
  single: {
    sorted: ['extension.js'],
    hash: 'e0b92d917da67fd10d8971f7fa11d301cc2c6531b9f55331585de7330b0d81b5',
  },
  ascii_order: {
    sorted: ['B.js', 'a-b.js', 'a.js', 'a/b.js', 'a_b.js', 'sub-x.js', 'sub/x.js'],
    hash: '35d81d5f9849ac60b2b16c9689048202337bea448e01349bab0022e97d259c21',
  },
  non_ascii_order: {
    sorted: ['z.js', 'é.js', 'Ａ.js', '\u{1F600}.js'],
    hash: 'a3ff38af0429aa23e65b93688e5ab9d963b114619d2142fe29fde85d2ceed216',
  },
  framing: {
    sorted: ['bin.dat', 'empty.txt'],
    hash: '6391d3c1d07a713dd89db4e2e89b856f70b0843ff82dfdf7b267aed127392c2e',
  },
};

describe('extension-hash.json vectors', () => {
  const { vectors } = buildExtensionHashVectors();

  it('exports exactly the pinned cases', () => {
    expect(vectors.map((v) => v.name)).toEqual(Object.keys(PINNED));
  });

  it.each(Object.entries(PINNED))('%s matches the independently computed values', (name, pin) => {
    const v = vectors.find((x) => x.name === name)!;
    expect(v.sorted_paths).toEqual(pin.sorted);
    expect(v.hash).toBe(pin.hash);
  });

  it('recomputes each hash from the exported files alone (the vector is self-contained)', () => {
    for (const v of vectors) {
      const entries = v.files.map((f) => ({ path: f.path, bytes: hexToBytes(f.content_hex) }));
      expect(extensionHashByteOrder(entries)).toBe(v.hash);
    }
  });

  it('lists every input out of order, so a missing sort fails', () => {
    for (const v of vectors.filter((x) => x.files.length > 1)) {
      expect(v.files.map((f) => f.path)).not.toEqual(v.sorted_paths);
    }
  });

  it("non_ascii_order disagrees with JavaScript's default (UTF-16) sort", () => {
    const v = vectors.find((x) => x.name === 'non_ascii_order')!;
    const utf16 = v.files.map((f) => f.path).sort();
    expect(utf16).not.toEqual(v.sorted_paths);
  });
});

describe('compareUtf8', () => {
  it('orders by bytes, with a prefix first', () => {
    expect(compareUtf8('a', 'a/b')).toBeLessThan(0);
    expect(compareUtf8('B', 'a')).toBeLessThan(0);
    expect(compareUtf8('Ａ', '\u{1F600}')).toBeLessThan(0);
    expect(compareUtf8('x', 'x')).toBe(0);
  });
});
