/**
 * Contract for the recorder's pure helpers that other recorders import.
 *
 * The JupyterLab recorder (`provjup`) imports these eight files directly from
 * this repo, as a git submodule, the same way it imports `log-core`. They are
 * not a published package, so moving one, renaming one, dropping an export or
 * giving it a vscode/Node dependency breaks `provjup`'s build on its next
 * submodule update. This test makes that a failure here instead.
 *
 * If a change here is intended, update this test AND tell the `provjup`
 * maintainers in the same PR. The longer-term plan is a shared
 * `packages/recorder-core` (provjup issue #58); until then, these paths are
 * the API.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as pasteClassifier from './events/paste-classifier.js';
import * as pastePayload from './events/paste-payload.js';
import * as inlineContentLimits from './events/inline-content-limits.js';
import * as externalChangeContent from './events/external-change-content.js';
import * as externalChangeDetector from './events/external-change-detector.js';
import * as explanationTags from './events/explanation-tags.js';
import * as expectedContent from './state/expected-content.js';
import * as expectedContentRegistry from './state/expected-content-registry.js';

// Type-only exports are pinned at compile time: `npm run typecheck` fails if
// any of these names disappears.
import type { PasteClassification } from './events/paste-classifier.js';
import type { PastePayloadFields } from './events/paste-payload.js';
import type { ExternalChangeContentFields } from './events/external-change-content.js';
import type { ExternalChangeResult } from './events/external-change-detector.js';
import type { ExplanationKind } from './events/explanation-tags.js';
import type { Delta } from './state/expected-content.js';
export type PinnedSharedHelperTypes = [
  PasteClassification,
  PastePayloadFields,
  ExternalChangeContentFields,
  ExternalChangeResult,
  ExplanationKind,
  Delta,
];

const SRC = dirname(fileURLToPath(import.meta.url));
const { MAX_INLINE_BYTES } = inlineContentLimits;

/** Path relative to `packages/recorder/src` → its module and runtime exports. */
const SHARED_HELPERS: ReadonlyArray<[string, Record<string, unknown>, string[]]> = [
  ['events/paste-classifier.ts', pasteClassifier, ['PASTE_MIN_INSERT_CHARS', 'classifyChange']],
  [
    'events/paste-payload.ts',
    pastePayload,
    ['HEAD_TAIL_BYTES', 'MAX_INLINE_BYTES', 'buildPastePayload'],
  ],
  ['events/inline-content-limits.ts', inlineContentLimits, ['HEAD_TAIL_BYTES', 'MAX_INLINE_BYTES']],
  [
    'events/external-change-content.ts',
    externalChangeContent,
    ['HEAD_TAIL_BYTES', 'MAX_INLINE_BYTES', 'buildExternalChangeContent'],
  ],
  ['events/external-change-detector.ts', externalChangeDetector, ['compareSavedContent']],
  [
    'events/explanation-tags.ts',
    explanationTags,
    ['DEFAULT_EXPLANATION_WINDOW_MS', 'DEFAULT_MAX_EXPLAINED_PATHS', 'ExplanationTagger'],
  ],
  ['state/expected-content.ts', expectedContent, ['ExpectedContent', 'RECENT_HASH_RING_SIZE']],
  [
    'state/expected-content-registry.ts',
    expectedContentRegistry,
    ['EXPECTED_CONTENT_MAX_FILES', 'ExpectedContentRegistry'],
  ],
];

/** Packages a shared helper may import. Anything else is a new dependency for every recorder. */
const ALLOWED_PACKAGES = [
  '@provenance/log-core',
  '@noble/hashes/sha2.js',
  '@noble/hashes/utils.js',
];

function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  for (const m of source.matchAll(/\bfrom\s+'([^']+)'|\bimport\s*\(?\s*'([^']+)'/g)) {
    specs.push((m[1] ?? m[2]) as string);
  }
  return specs;
}

describe('shared recorder helpers (imported by provjup)', () => {
  it.each(SHARED_HELPERS)('%s keeps its runtime exports', (_path, mod, exports) => {
    expect(Object.keys(mod).sort()).toEqual([...exports].sort());
  });

  it.each(SHARED_HELPERS)(
    '%s imports only log-core, @noble/hashes and the other helpers',
    (path) => {
      const helperPaths = new Set(SHARED_HELPERS.map(([p]) => p));
      for (const spec of importSpecifiers(readFileSync(join(SRC, path), 'utf8'))) {
        if (spec.startsWith('.')) {
          const target = join(dirname(path), spec).replace(/\\/g, '/').replace(/\.js$/, '.ts');
          expect(helperPaths, `${path} imports ${spec}`).toContain(target);
        } else {
          expect(ALLOWED_PACKAGES, `${path} imports ${spec}`).toContain(spec);
        }
      }
    },
  );

  describe('without Node globals (as in provjup’s browser)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    // ASCII, 2-, 3- and 4-byte codepoints, a lone surrogate (3 bytes as U+FFFD
    // under both encoders), and one past the inline cap.
    const SAMPLES = [
      'print(1)\n',
      'é ü',
      '日本語',
      '😀🎉',
      'a\uD800b',
      '😀'.repeat(MAX_INLINE_BYTES / 4 + 1),
    ];

    it.each(SAMPLES.map((s) => [s.slice(0, 12), s]))(
      'byte lengths match Buffer.byteLength: %j',
      (_label, text) => {
        const expected = Buffer.byteLength(text, 'utf8');
        vi.stubGlobal('Buffer', undefined);
        expect(pastePayload.buildPastePayload(text).length).toBe(expected);
        expect(externalChangeContent.buildExternalChangeContent(text).new_content_size).toBe(
          expected,
        );
      },
    );
  });
});
