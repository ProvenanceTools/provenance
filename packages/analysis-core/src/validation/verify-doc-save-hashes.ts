/**
 * Check 7 — Per-file doc.save hash consistency.
 * PRD §5.4 step 7.
 *
 * For each doc.save event, this check attempts to verify that the saved
 * content hash is consistent with the sequence of doc.change / paste events
 * that preceded it since the previous save (or doc.open).
 *
 * Reconstruction approach:
 *
 *  - We track in-memory content per file by applying doc.change deltas to a
 *    running string. We seed the string from the doc.open event's inlined
 *    `content` field when present (recorder v1.1+ ships up to 64 KB of
 *    initial content inside the payload). When `content` is absent — pre-
 *    v1.1 bundles, or files that exceeded the 64 KB inline cap and got
 *    `truncated: true` — we cannot reconstruct from scratch and mark the file
 *    as indeterminate until the next anchor.
 *  - A file this session never opened at all starts from `''`. That ASSUMPTION
 *    — the file did not exist, or was empty, before this session's first edit
 *    to it — is the only baseline available, and it is sound for a
 *    single-session bundle: the recorder emits doc.open for every recordable
 *    document, including the ones already open when the session starts, so a
 *    file with edits but no open is a file that came into existence here.
 *
 *    It is NOT sound once another session in the same bundle has touched the
 *    same path. A shared-repo group submission carries one session per partner,
 *    and a partner who edits a file that the OTHER partner's session had
 *    already filled would be measured against an empty baseline — so the save's
 *    honest whole-file sha256 could never match, and the check would report a
 *    hash mismatch against a submission with nothing wrong with it. The bundle
 *    itself contradicts the empty-file assumption there, so we drop it: a path
 *    carried by more than one session is indeterminate in any session that
 *    never observed its baseline (see `pathsSeenByMultipleSessions`). This is
 *    an absence of evidence, reported as such, not a finding against anyone.
 *
 *    Detection is untouched wherever a baseline WAS observed: a session that
 *    opened the file is reconstructed and compared exactly as before, in
 *    single- and multi-session bundles alike, and a tampered save hash there
 *    still fails.
 *  - For paste events with inline content (content field present), we apply
 *    the paste to the current tracked state by inserting the content at the
 *    target range.
 *  - A paste event with no inline content (a paste over the recorder's
 *    inline cap, only head/tail
 *    + sha256 recorded) makes reconstruction impossible. In that case we mark
 *    subsequent saves up to the next recoverable point as 'indeterminate' and
 *    emit a pass with an explanation.
 *  - After applying each delta we SHA-256 the resulting string and compare to
 *    doc.save.sha256. A mismatch is a failure.
 *  - An `fs.external_change` is handled as `reconstructFile` handles it:
 *      - One the index classifies as the recorder reporting the student's own
 *        save (the D1 rules in `src/index/reconstruct-file.ts`) is skipped
 *        entirely: no reseed, no taint. Older recorders log those with a
 *        `new_content` read before the student's latest keystroke, so
 *        reseeding from it would fail an honest save. Both replays read the
 *        verdict from `buildIndex`, so they cannot drift apart.
 *      - One with `new_content` whose sha256 is its `new_hash` reseeds the
 *        replay, so the saves after it are checked rather than skipped.
 *        The editor may not have taken that disk version, though: an open
 *        buffer with unsaved edits is not reloaded, and its next save
 *        overwrites the disk. So the next save passes if it matches either the
 *        disk version or the editor's own version (both replayed forward). If
 *        it matches neither, it is reported as not checked, never as a
 *        mismatch, and the file stays unchecked until the next anchor.
 *      - Any other one (a delete, no `new_content`, or a hash that does not
 *        match its content) leaves the file unchecked until the next anchor,
 *        and the save that follows is counted as not checked.
 *  - A save whose sha256 is not the current state but IS one of the file's
 *    recent states is an autosave observed late, and passes. The recorder
 *    hashes a save from an asynchronous disk read, so a keystroke landing
 *    between VS Code's write and that read is logged as a doc.change ahead of
 *    the doc.save while the save carries the pre-keystroke bytes. The recorder
 *    recognises exactly this against a ring of its buffer's recent states and
 *    logs it as a plain doc.save rather than an fs.external_change; this check
 *    mirrors that ring (see `RECENT_STATE_WINDOW`) so that every save the
 *    recorder accepted as the student's own is accepted here too. The live
 *    replay is NOT reseeded onto the stale snapshot: the buffer is ahead of it
 *    and authoritative, so the next save still verifies against it.
 *
 *    What this forgives is narrow. The accepted content is, by construction, a
 *    state the student's own recorded events produced moments earlier, so it
 *    cannot admit content the log does not account for. A state older than the
 *    window, a state that was never buffer content (including the half-applied
 *    state between the deltas of one change event), and any file this session
 *    never observed a baseline for all still fail exactly as before.
 *
 * Note: this check predates the Phase-3 `reconstructFile` indexer
 * (`src/index/reconstruct-file.ts`), which performs the same kind of replay
 * but with provenance tracking. The two implementations are kept in lockstep
 * by sharing the doc.open seed rule and the splice algorithm; if you change
 * one, audit the other.
 */

import { sha256Hex } from '@provenance/log-core';
import type { DocChangeDelta, Range } from '@provenance/log-core';
import type { HashedEnvelope } from '@provenance/log-core';
import type { Bundle } from '../loader/types.js';
import { buildIndex } from '../index/build-index.js';
import type { ValidationCheck } from './check-types.js';

// ---------------------------------------------------------------------------
// String content model helpers
// ---------------------------------------------------------------------------
//
// Position→offset is resolved against an incrementally-maintained line-start
// index rather than re-splitting the content on every lookup. The old
// `split('\n')`-per-call made this check O(n²) in the number of events; see
// `.notes/ingest-perf-investigation.md`. Kept in lockstep with the same model
// in `src/index/reconstruct-file.ts`.

/** Build the line-start index for a content string from scratch (O(content)). */
function computeLineStarts(content: string): number[] {
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10 /* '\n' */) starts.push(i + 1);
  }
  return starts;
}

/** First index `i` in the ascending array `arr` with `arr[i] > value`. */
function firstIndexAbove(arr: number[], value: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid]! > value) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Update `lineStarts` in place to reflect a splice that removed `[start, end)`
 * and inserted `inserted` at `start`. Mirrors the byte edit without scanning
 * the content.
 */
function updateLineStarts(
  lineStarts: number[],
  start: number,
  end: number,
  inserted: string,
): void {
  const lenDiff = inserted.length - (end - start);
  const lo = firstIndexAbove(lineStarts, start);
  const hi = firstIndexAbove(lineStarts, end);
  if (lenDiff !== 0) {
    for (let i = hi; i < lineStarts.length; i++) lineStarts[i] = lineStarts[i]! + lenDiff;
  }
  const newStarts: number[] = [];
  for (let i = 0; i < inserted.length; i++) {
    if (inserted.charCodeAt(i) === 10) newStarts.push(start + i + 1);
  }
  lineStarts.splice(lo, hi - lo, ...newStarts);
}

/** O(1) line/character → flat offset against a maintained `lineStarts` index. */
function offsetAt(content: string, lineStarts: number[], line: number, character: number): number {
  if (line < 0) return 0;
  if (line >= lineStarts.length) return content.length;
  const lineStart = lineStarts[line]!;
  const lineEnd = line + 1 < lineStarts.length ? lineStarts[line + 1]! - 1 : content.length;
  const offset = lineStart + Math.min(character, lineEnd - lineStart);
  return Math.min(offset, content.length);
}

// ---------------------------------------------------------------------------
// Per-file state during a session scan
// ---------------------------------------------------------------------------

type FileState = Replay & {
  /** True if a large paste (over the inline cap, no inline content) was seen since the
   *  last verified save. Content reconstruction is unreliable past this point. */
  indeterminate: boolean;
  /**
   * True while this session has never observed a baseline for the file (no
   * doc.open) AND another session in the bundle also touched the path, so the
   * "started empty" assumption is contradicted by the bundle. Distinguishes
   * that reason from the other indeterminate reasons when phrasing the verdict.
   */
  baselineUnobserved: boolean;
  /**
   * True if an fs.external_change that could not be replayed (a delete, no
   * `new_content`, or a hash mismatch) was seen since the last save.
   */
  externalChangeSinceSave: boolean;
  /**
   * After an fs.external_change reseeded `content` from disk: the editor's own
   * version, replayed forward alongside it, until the next save shows which one
   * the editor held. `undefined` when no reseed is pending; `null` when one is
   * pending but the editor's version was not known (the file was unchecked).
   */
  editorVersion?: Replay | null | undefined;
  /**
   * The file's most recent content states, oldest first, current last; at most
   * `RECENT_STATE_WINDOW` entries. `null` while there is no replay lineage the
   * recorder would have held a ring for: before this session's doc.open seeded
   * the content, and from any point reconstruction went indeterminate.
   */
  recent: RecentState[] | null;
};

/**
 * How many recent content states a late-observed save may match, current state
 * included.
 *
 * Mirrors `RECENT_HASH_RING_SIZE` in `recorder/src/state/expected-content.ts`,
 * which cannot be imported from here (analysis-core does not depend on the
 * recorder). The two must stay equal: a smaller window here would report as a
 * mismatch saves the recorder deliberately logged as the student's own, and a
 * larger one would forgive snapshots the recorder itself classified as
 * external writes. The recorder records one state per content-change event,
 * seeded by the content at doc.open, and never clears the ring on save; so does
 * this check.
 */
export const RECENT_STATE_WINDOW = 32;

/**
 * One recent content state. The content is held by reference (the replay
 * builds a new string per edit anyway) and hashed only when a save fails to
 * match the current state, so the common case costs no extra hashing. The hash
 * is memoised because a replay that has genuinely diverged mismatches at every
 * later save, and must not re-hash the whole window each time.
 */
type RecentState = { content: string; hash: string | null };

/** Record the current content as the newest recent state, evicting the oldest. */
function recordState(state: FileState): void {
  if (state.recent === null) return;
  state.recent.push({ content: state.content, hash: null });
  if (state.recent.length > RECENT_STATE_WINDOW) state.recent.shift();
}

/** Whether `hash` is one of the file's recent states other than the current one. */
function isRecentState(state: FileState, hash: string): boolean {
  if (state.recent === null) return false;
  // The newest entry is the current state, already compared by the caller.
  for (let i = state.recent.length - 2; i >= 0; i--) {
    const entry = state.recent[i]!;
    entry.hash ??= sha256Hex(entry.content);
    if (entry.hash === hash) return true;
  }
  return false;
}

/**
 * A replayed text and its line index: the file state, or the editor's version beside it.
 * Invariant: `lineStarts[0] === 0` and stays consistent with `content`.
 */
type Replay = { content: string; lineStarts: number[] };

/** Splice `[start, end)` → `replacement` in `state`, maintaining the line index. */
function spliceFileState(state: Replay, start: number, end: number, replacement: string): void {
  state.content = state.content.slice(0, start) + replacement + state.content.slice(end);
  updateLineStarts(state.lineStarts, start, end, replacement);
}

/** Apply a single DocChangeDelta to `state`. */
function applyDelta(state: Replay, delta: DocChangeDelta): void {
  const start = offsetAt(
    state.content,
    state.lineStarts,
    delta.range.start.line,
    delta.range.start.character,
  );
  const end = offsetAt(
    state.content,
    state.lineStarts,
    delta.range.end.line,
    delta.range.end.character,
  );
  spliceFileState(state, start, end, delta.text);
}

/** Apply a paste to `state` given a target Range and text. */
function applyPaste(state: Replay, range: Range, text: string): void {
  const start = offsetAt(state.content, state.lineStarts, range.start.line, range.start.character);
  const end = offsetAt(state.content, state.lineStarts, range.end.line, range.end.character);
  spliceFileState(state, start, end, text);
}

// ---------------------------------------------------------------------------
// Main check
// ---------------------------------------------------------------------------

type SaveFailure = {
  sessionId: string;
  seq: number;
  path: string;
  reason: 'hash_mismatch' | 'indeterminate';
  detail: string;
};

/** Event kinds whose payloads carry a `path` this check models content for. */
const CONTENT_BEARING_KINDS = new Set([
  'doc.open',
  'doc.change',
  'paste',
  'doc.save',
  'fs.external_change',
]);

/**
 * Paths that more than one session in the bundle touches.
 *
 * For these, a session that never observed the file's baseline cannot assume it
 * started empty — another session was working on the same file, and on a
 * shared-repo group submission that is the normal, honest case rather than a
 * suspicious one. See the module header.
 *
 * Deliberately keyed on the SESSION rather than the contributor: two sessions of
 * the same student have the same problem as two partners, and the check has no
 * need to resolve identity to know that its empty-file assumption is contradicted.
 */
function pathsSeenByMultipleSessions(bundle: Bundle): ReadonlySet<string> {
  const sessionsByPath = new Map<string, Set<string>>();
  for (const session of bundle.sessions) {
    for (const event of session.events) {
      if (!CONTENT_BEARING_KINDS.has(event.kind)) continue;
      const path = (event.data as { path?: unknown } | null)?.path;
      if (typeof path !== 'string') continue;
      let seen = sessionsByPath.get(path);
      if (seen === undefined) {
        seen = new Set();
        sessionsByPath.set(path, seen);
      }
      seen.add(session.sessionId);
    }
  }

  const shared = new Set<string>();
  for (const [path, sessions] of sessionsByPath) {
    if (sessions.size > 1) shared.add(path);
  }
  return shared;
}

/**
 * Scan all events in one session for doc.save hash consistency.
 */
function checkSession(
  sessionId: string,
  events: readonly HashedEnvelope[],
  sharedPaths: ReadonlySet<string>,
  suppressed: ReadonlySet<string>,
): { failures: SaveFailure[]; indeterminates: SaveFailure[]; lateObservedSaves: number } {
  const fileStates = new Map<string, FileState>();

  function getOrCreate(path: string): FileState {
    let state = fileStates.get(path);
    if (!state) {
      // A path another session also touched has no defensible empty baseline
      // here until a doc.open in THIS session supplies one.
      const unobserved = sharedPaths.has(path);
      state = {
        content: '',
        lineStarts: [0],
        indeterminate: unobserved,
        baselineUnobserved: unobserved,
        externalChangeSinceSave: false,
        recent: null,
      };
      fileStates.set(path, state);
    }
    return state;
  }

  const failures: SaveFailure[] = [];
  const indeterminates: SaveFailure[] = [];
  let lateObservedSaves = 0;

  for (const event of events) {
    switch (event.kind) {
      case 'doc.open': {
        // Recorder v1.1+ inlines the file's initial content (up to 64 KB) in
        // the doc.open payload. When present, seed the running content from
        // it so that subsequent deltas resolve against the correct baseline
        // and the first save can actually be verified. When absent — older
        // recorders, or files that hit the 64 KB inline cap and carry
        // `truncated: true` — we have no way to recover initial content and
        // mark the file as indeterminate.
        const data = event.data as { path: string; sha256: string; content?: string };
        const state = getOrCreate(data.path);
        // Either way, this session DID observe the file being opened, so the
        // "never saw a baseline" reason stops applying. A contentless open
        // (pre-v1.1, or over the inline cap) stays indeterminate — but for the
        // cap reason, which is the more specific one to report.
        state.baselineUnobserved = false;
        if (typeof data.content === 'string') {
          state.content = data.content;
          state.lineStarts = computeLineStarts(data.content);
          state.indeterminate = false;
          // Ground truth from disk: it settles any outside change before it.
          state.externalChangeSinceSave = false;
          state.editorVersion = undefined;
          // The recorder seeds its ring from the content at open, and keeps the
          // ring it already had if the file was opened before.
          state.recent ??= [];
          recordState(state);
        } else {
          state.indeterminate = true;
          state.recent = null;
          state.editorVersion = undefined;
        }
        break;
      }

      case 'doc.change': {
        const data = event.data as { path: string; deltas: DocChangeDelta[] };
        const state = getOrCreate(data.path);
        if (!state.indeterminate) {
          // Apply each delta in order.
          for (const delta of data.deltas) {
            applyDelta(state, delta);
            if (state.editorVersion) applyDelta(state.editorVersion, delta);
          }
          // One state per change event, not per delta: the states between the
          // deltas of one event were never buffer content.
          recordState(state);
        }
        break;
      }

      case 'paste': {
        const data = event.data as {
          path: string;
          range: Range;
          content?: string;
          length: number;
          sha256: string;
        };
        const state = getOrCreate(data.path);
        if (state.indeterminate) break;

        if (data.content !== undefined) {
          // Inline paste — apply it.
          applyPaste(state, data.range, data.content);
          if (state.editorVersion) applyPaste(state.editorVersion, data.range, data.content);
          recordState(state);
        } else {
          // Large paste: content not available inline. Reconstruction is no
          // longer possible until the next verified anchor.
          state.indeterminate = true;
          state.recent = null;
          state.editorVersion = undefined;
        }
        break;
      }

      case 'fs.external_change': {
        // The recorder reporting the student's own save (D1): not a change at all.
        if (suppressed.has(`${sessionId}:${event.seq}`)) break;

        const data = event.data as {
          path: string;
          operation?: string;
          new_hash?: string;
          new_content?: string;
        };
        const state = getOrCreate(data.path);
        const newContent = data.new_content;
        const replayable =
          (data.operation ?? 'modify') !== 'delete' &&
          typeof newContent === 'string' &&
          sha256Hex(newContent) === data.new_hash;

        if (replayable) {
          // Keep the editor's own version beside the disk version until the next
          // save shows which one the editor held. A second change before that
          // save keeps the first one's editor version: the editor has not moved.
          if (state.editorVersion === undefined) {
            state.editorVersion = state.indeterminate
              ? null
              : { content: state.content, lineStarts: state.lineStarts };
          }
          state.content = newContent;
          state.lineStarts = computeLineStarts(newContent);
          state.indeterminate = false;
          state.baselineUnobserved = false;
          state.externalChangeSinceSave = false;
          // The recorder resets its model to the disk content, keeping its ring.
          state.recent ??= [];
          recordState(state);
          break;
        }

        // Nothing to replay from: unchecked until the next anchor.
        state.externalChangeSinceSave = true;
        state.indeterminate = true;
        state.recent = null;
        state.editorVersion = undefined;
        break;
      }

      case 'doc.save': {
        const data = event.data as { path: string; sha256: string };
        const state = getOrCreate(data.path);

        if (state.indeterminate) {
          const afterExternalChange = state.externalChangeSinceSave;
          state.externalChangeSinceSave = false;
          indeterminates.push({
            sessionId,
            seq: event.seq,
            path: data.path,
            reason: 'indeterminate',
            detail: afterExternalChange
              ? `Save at seq ${event.seq} (${data.path}): not checked — the file changed outside ` +
                `the editor before it, and the change carries no content to replay from (a ` +
                `delete, a file over the recorder's inline cap, or an older recorder). Relying ` +
                `on doc.save sha256 alone.`
              : state.baselineUnobserved
                ? `Save at seq ${event.seq} (${data.path}): not checked — this session never ` +
                  `observed the file's starting content, and another session in this bundle also ` +
                  `worked on it, so there is no baseline to reconstruct from. Relying on doc.save ` +
                  `sha256 alone.`
                : `Save at seq ${event.seq} (${data.path}): reconstruction not possible — ` +
                  `file was opened with unknown content or contained a large paste (over the recorder's inline cap, 64 KB in v1.1.2+). ` +
                  `Relying on doc.save sha256 alone.`,
          });
          // Can't recover content from sha256 — stay indeterminate.
          break;
        }

        // Reconstruction is possible — compare hashes.
        const computedHash = sha256Hex(state.content);
        const editorVersion = state.editorVersion;
        state.editorVersion = undefined;
        if (editorVersion !== undefined && computedHash !== data.sha256) {
          // The first save after a replayed outside change. The editor may have
          // kept its own version (an open buffer with unsaved edits is not
          // reloaded) and now written it over the disk.
          if (editorVersion !== null && sha256Hex(editorVersion.content) === data.sha256) {
            state.content = editorVersion.content;
            state.lineStarts = editorVersion.lineStarts;
            state.recent = [];
            recordState(state);
            break;
          }
          if (!isRecentState(state, data.sha256)) {
            // Neither version accounts for it. Without knowing which one the
            // editor held this is not evidence of anything: report it unchecked.
            indeterminates.push({
              sessionId,
              seq: event.seq,
              path: data.path,
              reason: 'indeterminate',
              detail:
                `Save at seq ${event.seq} (${data.path}): not checked — the file changed ` +
                `outside the editor before it, and the save matches neither the changed file ` +
                `nor the editor's own version. Relying on doc.save sha256 alone.`,
            });
            state.indeterminate = true;
            state.recent = null;
            break;
          }
        }
        if (computedHash !== data.sha256 && isRecentState(state, data.sha256)) {
          // Autosave observed late: the disk snapshot predates keystrokes
          // already applied. Keep the live replay; it is ahead and authoritative.
          lateObservedSaves++;
        } else if (computedHash !== data.sha256) {
          failures.push({
            sessionId,
            seq: event.seq,
            path: data.path,
            reason: 'hash_mismatch',
            detail:
              `Save at seq ${event.seq} (${data.path}): computed sha256 ${computedHash} ` +
              `does not match recorded sha256 ${data.sha256}.`,
          });
        }
        // Hash matched or mismatched — keep content for next interval.
        break;
      }

      default:
        break;
    }
  }

  return { failures, indeterminates, lateObservedSaves };
}

// ---------------------------------------------------------------------------
// Exported check
// ---------------------------------------------------------------------------

/**
 * The `fs.external_change` events the index classifies as the recorder reporting
 * the student's own save (D1, D1b, D1c), keyed `${sessionId}:${seq}`. Read from
 * `buildIndex`, the one place the rules are evaluated, so this check and
 * `reconstructFile` always agree.
 */
function selfInflictedExternalChanges(bundle: Bundle): ReadonlySet<string> {
  const keys = new Set<string>();
  const any = bundle.sessions.some((s) => s.events.some((e) => e.kind === 'fs.external_change'));
  if (!any) return keys;
  const index = buildIndex(bundle);
  for (const globalIdx of index.selfInflictedExternalChanges ?? []) {
    const e = index.ordered[globalIdx];
    if (e !== undefined) keys.add(`${e.sessionId}:${e.seq}`);
  }
  return keys;
}

export function verifyDocSaveHashes(bundle: Bundle): ValidationCheck {
  const allFailures: SaveFailure[] = [];
  const allIndeterminates: SaveFailure[] = [];
  let allLateObservedSaves = 0;
  const sharedPaths = pathsSeenByMultipleSessions(bundle);
  const suppressed = selfInflictedExternalChanges(bundle);

  for (const session of bundle.sessions) {
    const { failures, indeterminates, lateObservedSaves } = checkSession(
      session.sessionId,
      session.events,
      sharedPaths,
      suppressed,
    );
    allFailures.push(...failures);
    allIndeterminates.push(...indeterminates);
    allLateObservedSaves += lateObservedSaves;
  }

  if (allFailures.length > 0) {
    const descriptions = allFailures.map((f) => f.detail).join(' | ');
    return {
      id: 'doc_save_hashes',
      label: 'Doc save hash consistency',
      status: 'fail',
      detail: `${allFailures.length} save hash mismatch(es): ${descriptions}`,
      supportingSeqs: allFailures.map((f) => ({ sessionId: f.sessionId, seq: f.seq })),
    };
  }

  const notes: string[] = [];
  if (allIndeterminates.length > 0) {
    notes.push(
      `${allIndeterminates.length} save(s) could not be reconstructed (file opened with unknown ` +
        `content, paste exceeded the recorder's inline cap, 64 KB in v1.1.2+, or the file was ` +
        `shared with another session that established content this one never observed); relying ` +
        `on doc.save sha256 alone for those.`,
    );
  }
  if (allLateObservedSaves > 0) {
    notes.push(
      `${allLateObservedSaves} save(s) recorded the file as it was a few keystrokes before the ` +
        `save was logged (an autosave that completed while typing continued); each matches a ` +
        `state the recorded edits produced, so they are consistent.`,
    );
  }
  if (notes.length > 0) {
    return {
      id: 'doc_save_hashes',
      label: 'Doc save hash consistency',
      status: 'pass',
      detail: notes.join(' '),
    };
  }

  return {
    id: 'doc_save_hashes',
    label: 'Doc save hash consistency',
    status: 'pass',
  };
}
