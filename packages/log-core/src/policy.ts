/**
 * Capture policy — the professor-facing control over what a recorder records.
 *
 * Program spec: `docs/superpowers/specs/2026-08-18-multicourse-program-architecture.md` §4.
 *
 * The block lives INSIDE the course-signed manifest payload, which is the whole
 * point: a professor can turn capture down, a student cannot turn it off.
 *
 * ```jsonc
 * "policy": {
 *   "capture": {
 *     "selection_change":      true,
 *     "focus_change":          true,
 *     "terminal":              true,
 *     "cell_execute":          true,
 *     "heartbeat_interval_ms": 30000   // clamped to [5000, 120000]
 *   }
 * }
 * ```
 *
 * ## The hard floor
 *
 * Most event kinds cannot be disabled at all, because validation checks 3–8 and
 * the integrity story depend on them. The floor is enforced **by the schema
 * itself**: a floor event simply has no key in `policy.capture`, so there is no
 * way to express "off" for it. {@link FLOOR_EVENT_KINDS} is that set written out
 * so an implementation can assert it, and {@link POLICY_GATED_EVENT_KINDS} is
 * its complement — the only kinds a policy can reach.
 *
 * ## Where the floor is drawn
 *
 * **A signal whose absence degrades correctness — rather than merely detail —
 * must not be a policy knob.** The floor is defined by what reconstruction,
 * validation, and the heuristics' *exculpatory* checks depend on, not by privacy
 * sensitivity. A signal being sensitive is an argument *for* giving it a knob; a
 * signal being load-bearing is a *veto* on one. Apply that test before adding
 * any key here.
 *
 * Two knobs failed it and were removed. `doc_open_close`, because
 * `DocOpenPayload.content` is the reconstruction seed: a course could switch off
 * file reconstruction, replay, and the Source tab for its whole cohort with
 * nothing warning it that it had. And `inline_content`, because `internal_move`
 * needs the paste content to **downgrade** a `large_paste` flag — it is how the
 * system recognises a student cutting their own code out of one file and pasting
 * it into another, which is entirely legitimate. Strip the content and that
 * exculpatory check cannot run, so genuine self-relocations keep full severity
 * on a flag used in academic-integrity proceedings. A course being able to make
 * the system more likely to falsely accuse its own students is not a legitimate
 * configuration.
 *
 * Note the size cap is a different mechanism and stays: `paste` and
 * `fs.external_change` content over the recorder's inline limit is still
 * truncated to head/tail, because unbounded file bytes in the hash chain is a
 * payload problem, not a policy one.
 *
 * ## The absence-vs-disabled rule
 *
 * The effective policy MUST travel into the bundle (it does, inside the manifest
 * carried by `session.start`). Without it the analyzer cannot tell "this student
 * produced no `selection.change` events" from "this course disabled
 * `selection.change`", and heuristics mis-fire on the difference. Any heuristic
 * consuming an optional signal must consult the recorded policy and return
 * *not-applicable* rather than a flag or a zero.
 *
 * ## Permanent constraint: no user-derived object keys
 *
 * Every key in `policy.capture` is a fixed ASCII identifier chosen by us, and
 * every future addition must be too. Never a course id, assignment id, path, or
 * any other user-supplied string promoted to a key. provnvim's hand-rolled Lua
 * JCS sorts object keys bytewise while the JS and Kotlin implementations sort by
 * UTF-16 code unit; the two agree only for ASCII. A non-ASCII key would silently
 * produce divergent canonical bytes and break signature cross-verification
 * between recorders. Values are unconstrained. See also `course-cert.ts`.
 */

import type { EventKind } from './events.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The `policy` block exactly as it appears in the manifest — every key optional,
 * because a course may specify only the knobs it cares about.
 *
 * NOTE: this type describes the *known* keys. When canonicalizing for signature
 * purposes the block is passed through verbatim, unknown keys included, because
 * it sits inside the course-signed payload and must round-trip byte-for-byte.
 */
export type CapturePolicyBlock = {
  capture?: {
    selection_change?: boolean;
    focus_change?: boolean;
    terminal?: boolean;
    cell_execute?: boolean;
    heartbeat_interval_ms?: number;
  };
  /**
   * Whether this course requires its students to enrol (program spec §5).
   *
   * Not a capture knob — it governs nothing about what is recorded, and the
   * bundle is byte-identical either way. It lives in the `policy` block anyway
   * for two reasons: it is a professor-facing course setting, which is what this
   * block is; and `policy` is the ONE signed manifest field passed to
   * `canonicalize` verbatim in all three recorders, so a key added here rides
   * into the signed payload without touching any recorder's key-enumerating
   * payload builder. A new TOP-LEVEL manifest field would have to land in
   * `manifest.ts`, provjet's `Manifest.kt`, and provnvim's `manifest.lua`
   * simultaneously or signature verification would break wherever it had not.
   *
   * (This is why the type is still called `CapturePolicyBlock` while carrying a
   * non-capture key. Renaming it to `ManifestPolicyBlock` is the honest fix and
   * is deliberately not done here — the name is quoted in doc-comments across
   * two sibling repos.)
   *
   * ## What `required: false` does, and what it emphatically does not
   *
   * It is COSMETIC. It suppresses the un-enrolled status-bar suffix and the
   * enrollment nudge, and nothing else. A student who holds a credential still
   * emits their `session.start.identity` block; the enrollment commands still
   * work; no new skip reason exists; the event stream, hash chain, and seal are
   * untouched. Un-enrolled was already a fully-supported, non-degraded state —
   * all it costs is attribution, which is why a course that does no group work
   * can switch the prompting off without losing anything it was using.
   *
   * Absent means `true`, permanently: every manifest ever issued carries no key
   * here and every one of them means "required".
   */
  enrollment?: {
    required?: boolean;
  };
};

/** The resolved enrollment policy a recorder actually runs against. */
export type EnrollmentPolicy = {
  /**
   * Does this course want its students told they are un-enrolled?
   *
   * `false` silences the status-bar suffix and the nudge. It does NOT stop an
   * enrolled student's identity from being emitted — see the block type above.
   */
  required: boolean;
};

/** The resolved, fully-populated policy a recorder actually runs against. */
export type CapturePolicy = {
  /** Capture `selection.change` events. */
  selection_change: boolean;
  /** Capture `focus.change` events. */
  focus_change: boolean;
  /** Capture `terminal.open` and `terminal.command` events. */
  terminal: boolean;
  /**
   * Capture `cell.execute` and `cell.outputs_clear` (notebook recorders only).
   *
   * Gated rather than floor for the same reason as `terminal`: run history is
   * exculpatory detail, but reconstruction and validation do not read it.
   */
  cell_execute: boolean;
  /** Heartbeat cadence in milliseconds, always within the clamp range. */
  heartbeat_interval_ms: number;
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Applied when the manifest carries no `policy` block at all, and per-key when a
 * key is absent or malformed. Everything on, 30s heartbeat — i.e. exactly the
 * v1.x recorder behaviour, so a 1.x manifest resolves to today's capture set.
 */
export const DEFAULT_CAPTURE_POLICY: CapturePolicy = {
  selection_change: true,
  focus_change: true,
  terminal: true,
  cell_execute: true,
  heartbeat_interval_ms: 30_000,
};

/**
 * Applied when the manifest carries no `policy.enrollment` block, and when
 * `required` is absent or malformed.
 *
 * Required, because that is what every manifest issued before this key existed
 * means, and because the safe reading of a garbled value is the status quo — a
 * course that wrote nonsense here has not asked us to stop prompting.
 */
export const DEFAULT_ENROLLMENT_POLICY: EnrollmentPolicy = {
  required: true,
};

/** Inclusive lower clamp for `heartbeat_interval_ms` (program spec §4). */
export const HEARTBEAT_INTERVAL_MIN_MS = 5_000;

/** Inclusive upper clamp for `heartbeat_interval_ms` (program spec §4). */
export const HEARTBEAT_INTERVAL_MAX_MS = 120_000;

/**
 * Event kinds that can NEVER be disabled, because validation checks 3–8 and the
 * integrity story depend on them.
 *
 * These have no key in `policy.capture` **by design** — the schema is the
 * enforcement mechanism, this list is only the assertable statement of it. Do
 * not add a `policy.capture` key for anything on this list.
 *
 * `session.heartbeat` is here because bundle-level Active/Idle and the
 * `gap_in_heartbeats` heuristic depend on it; only its *interval* is tunable.
 *
 * `paste.anomaly` is on the floor by the schema rule (it has no
 * `policy.capture` key) even though program spec §4's prose list omits it. It is
 * a paste-integrity signal, so floor is the correct and safe reading.
 *
 * `doc.open` and `doc.close` are here — there was briefly a `doc_open_close`
 * knob, and it was removed. `DocOpenPayload.content` is the **reconstruction
 * seed**: `reconstruct-file.ts` starts from it, so switching `doc.open` off
 * breaks file reconstruction, replay, and the Source tab for the entire cohort,
 * with nothing telling the course it had done that. That makes it load-bearing,
 * and load-bearing vetoes a knob regardless of how sensitive the signal is.
 * `DocClosePayload` is `{ path }` only — no content, no reconstruction role, and
 * so negligible privacy exposure: a knob governing a bare path is surface for
 * nothing. Both are floor.
 *
 * `peer.observed` is here, and it is the one entry on this list that the "where
 * the floor is drawn" test below does NOT obviously reach — so it is spelled out
 * rather than left to be inferred.
 *
 * It is the most privacy-sensitive signal in the protocol: it is the only one
 * describing a DIFFERENT student's artifact. By the stated test — sensitivity is
 * an argument FOR a knob — that points at a `policy.capture` key, and the CPHS
 * question it depends on (collaboration spec §8 item 5: is one student's
 * recorder hashing another student's log inside the approved protocol?) is
 * OPEN and explicitly gates Tier 4.
 *
 * **DECIDED 2026-08-20: floor, confirmed by the product owner.** Three reasons,
 * in the order that settled it:
 *
 *  1. The floor test in this file is "what reconstruction and validation depend
 *     on", NOT privacy sensitivity — sensitivity is explicitly not the criterion.
 *     Deletion detection is a validation concern, so the floor is where it lands.
 *  2. It is SELF-LIMITING. With no foreign `.slog` in `.provenance/` there is
 *     nothing to witness, so it only ever activates in a shared repo — exactly
 *     the situation where partner visibility was already the consent question.
 *     A knob would therefore buy privacy only where no privacy was at stake.
 *  3. A course that could switch it off could silently disable its own deletion
 *     detection, which is the one protection a student cannot supply for
 *     themselves.
 *
 * Collaboration spec §5.6 remains the right home for the other half: whether
 * witnessing was AVAILABLE is a `session.start` capability report, alongside
 * `git_capture`. A capability report says "I could not do this"; a capture knob
 * says "I was told not to". Those are different facts and only the first is
 * needed here.
 *
 * No recorder emits the kind yet — the writer half lands after these readers,
 * per program spec §9 — so this placement governs nothing that exists today and
 * everything that will.
 *
 * `paste` and `fs.external_change` were always floor as *events*; what changed is
 * that their content fields are too. There was briefly an `inline_content` knob
 * that stripped the snippets while leaving the events, and it was removed for the
 * reason set out in the module docstring: `internal_move` reads paste content to
 * downgrade `large_paste`, so stripping it makes the system *more* accusatory,
 * not less informative.
 */
export const FLOOR_EVENT_KINDS = [
  'session.start',
  'session.end',
  'session.resumed',
  'session.heartbeat',
  'doc.open',
  'doc.close',
  'doc.change',
  'doc.save',
  'paste',
  'paste.anomaly',
  'fs.external_change',
  'git.event',
  'clock.skew',
  'chain.broken',
  'ext.snapshot',
  'ext.activate',
  'recorder.degraded',
  'recorder.recovered_from_corruption',
  'peer.observed',
] as const satisfies readonly EventKind[];

/**
 * The complement of {@link FLOOR_EVENT_KINDS}: every event kind a policy can
 * switch off, mapped to the boolean key that switches it.
 *
 * `FLOOR_EVENT_KINDS ∪ keys(POLICY_GATED_EVENT_KINDS)` is exactly `EventKind`;
 * `policy.test.ts` asserts that at compile time.
 */
export const POLICY_GATED_EVENT_KINDS = {
  'selection.change': 'selection_change',
  'focus.change': 'focus_change',
  'terminal.open': 'terminal',
  'terminal.command': 'terminal',
  'cell.execute': 'cell_execute',
  'cell.outputs_clear': 'cell_execute',
} as const satisfies Readonly<Partial<Record<EventKind, keyof CapturePolicy>>>;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function resolveBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Clamp `heartbeat_interval_ms` into `[HEARTBEAT_INTERVAL_MIN_MS,
 * HEARTBEAT_INTERVAL_MAX_MS]`.
 *
 * A non-number, `NaN`, or non-finite value falls back to the default rather than
 * clamping — clamping `NaN` is meaningless, and a course that wrote garbage here
 * should get the safe cadence, not the floor.
 */
function resolveHeartbeatInterval(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_CAPTURE_POLICY.heartbeat_interval_ms;
  }
  if (value < HEARTBEAT_INTERVAL_MIN_MS) return HEARTBEAT_INTERVAL_MIN_MS;
  if (value > HEARTBEAT_INTERVAL_MAX_MS) return HEARTBEAT_INTERVAL_MAX_MS;
  return value;
}

/**
 * Resolve a manifest `policy` block into the effective {@link CapturePolicy}.
 *
 * Total by construction: any absent, malformed, or out-of-range input resolves
 * to a well-defined value, so this never fails and returns no `Result`. A
 * missing block (a 1.x manifest, or a 2.0 manifest whose course specified
 * nothing) resolves to {@link DEFAULT_CAPTURE_POLICY}.
 *
 * Takes `unknown` so it can be applied directly to untrusted parsed JSON.
 */
export function resolveCapturePolicy(block?: CapturePolicyBlock | unknown): CapturePolicy {
  if (typeof block !== 'object' || block === null || Array.isArray(block)) {
    return { ...DEFAULT_CAPTURE_POLICY };
  }
  const capture = (block as Record<string, unknown>)['capture'];
  if (typeof capture !== 'object' || capture === null || Array.isArray(capture)) {
    return { ...DEFAULT_CAPTURE_POLICY };
  }
  const c = capture as Record<string, unknown>;

  return {
    selection_change: resolveBool(c['selection_change'], DEFAULT_CAPTURE_POLICY.selection_change),
    focus_change: resolveBool(c['focus_change'], DEFAULT_CAPTURE_POLICY.focus_change),
    terminal: resolveBool(c['terminal'], DEFAULT_CAPTURE_POLICY.terminal),
    cell_execute: resolveBool(c['cell_execute'], DEFAULT_CAPTURE_POLICY.cell_execute),
    heartbeat_interval_ms: resolveHeartbeatInterval(c['heartbeat_interval_ms']),
  };
}

/**
 * Resolve a manifest `policy` block into the effective {@link EnrollmentPolicy}.
 *
 * Total by construction, exactly like {@link resolveCapturePolicy}: every
 * absent or malformed input resolves to {@link DEFAULT_ENROLLMENT_POLICY}, so
 * this never fails and returns no `Result`. Takes `unknown` so it can be applied
 * directly to untrusted parsed JSON.
 *
 * Note this reads the SAME block as `resolveCapturePolicy` and the two are
 * independent: a course may set either without the other.
 *
 * **Do not call this on an unverified manifest.** Below 2.0 the `policy` block
 * is not inside the signed payload, so a student could staple one on. The
 * version gate lives in each recorder's manifest loader — see
 * `resolveVerifiedEnrollmentPolicy` — not here, because this function is also
 * used by readers that have already established the version.
 */
export function resolveEnrollmentPolicy(block?: CapturePolicyBlock | unknown): EnrollmentPolicy {
  if (typeof block !== 'object' || block === null || Array.isArray(block)) {
    return { ...DEFAULT_ENROLLMENT_POLICY };
  }
  const enrollment = (block as Record<string, unknown>)['enrollment'];
  if (typeof enrollment !== 'object' || enrollment === null || Array.isArray(enrollment)) {
    return { ...DEFAULT_ENROLLMENT_POLICY };
  }
  const e = enrollment as Record<string, unknown>;

  return {
    required: resolveBool(e['required'], DEFAULT_ENROLLMENT_POLICY.required),
  };
}

/**
 * Is `kind` captured under `policy`?
 *
 * Floor kinds always return `true` — there is no key that could turn them off.
 */
export function isEventKindCaptured(kind: EventKind, policy: CapturePolicy): boolean {
  const gate = (POLICY_GATED_EVENT_KINDS as Readonly<Record<string, keyof CapturePolicy>>)[kind];
  if (gate === undefined) return true;
  const value = policy[gate];
  // Every gated kind maps to a boolean key; the numeric key is never a gate.
  return typeof value === 'boolean' ? value : true;
}
