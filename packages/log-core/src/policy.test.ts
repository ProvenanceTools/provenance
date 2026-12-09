import { describe, it, expect } from 'vitest';
import {
  resolveCapturePolicy,
  isEventKindCaptured,
  DEFAULT_CAPTURE_POLICY,
  FLOOR_EVENT_KINDS,
  POLICY_GATED_EVENT_KINDS,
  DEFAULT_ENROLLMENT_POLICY,
  resolveEnrollmentPolicy,
  HEARTBEAT_INTERVAL_MIN_MS,
  HEARTBEAT_INTERVAL_MAX_MS,
} from './policy.js';
import type { CapturePolicy } from './policy.js';
import type { EventKind } from './events.js';

// ---------------------------------------------------------------------------
// resolveCapturePolicy — defaults
// ---------------------------------------------------------------------------

describe('resolveCapturePolicy defaults', () => {
  it('resolves an absent block to the defaults (a 1.x manifest gets today’s behaviour)', () => {
    expect(resolveCapturePolicy(undefined)).toEqual(DEFAULT_CAPTURE_POLICY);
  });

  it('defaults everything on with a 30s heartbeat', () => {
    expect(DEFAULT_CAPTURE_POLICY).toEqual({
      selection_change: true,
      focus_change: true,
      terminal: true,
      cell_execute: true,
      heartbeat_interval_ms: 30_000,
    });
  });

  it('exposes exactly the keys the spec lists — no more, no less', () => {
    // The key set IS the contract: every key here is a way for a course to make
    // the system see less. A key that should never have existed is removed, not
    // deprecated, so a manifest carrying it resolves as an unknown key.
    expect(Object.keys(DEFAULT_CAPTURE_POLICY).sort()).toEqual([
      'cell_execute',
      'focus_change',
      'heartbeat_interval_ms',
      'selection_change',
      'terminal',
    ]);
  });

  it('resolves an empty block, an empty capture object, and a null block to the defaults', () => {
    expect(resolveCapturePolicy({})).toEqual(DEFAULT_CAPTURE_POLICY);
    expect(resolveCapturePolicy({ capture: {} })).toEqual(DEFAULT_CAPTURE_POLICY);
    expect(resolveCapturePolicy(null)).toEqual(DEFAULT_CAPTURE_POLICY);
  });

  it('returns a fresh object rather than aliasing DEFAULT_CAPTURE_POLICY', () => {
    const resolved = resolveCapturePolicy(undefined);
    expect(resolved).not.toBe(DEFAULT_CAPTURE_POLICY);
  });

  it.each([42, 'policy', [], [{ capture: {} }]])(
    'resolves the non-object block %j to the defaults',
    (block) => {
      expect(resolveCapturePolicy(block)).toEqual(DEFAULT_CAPTURE_POLICY);
    },
  );

  it('falls back per key: only the keys the course specified move', () => {
    expect(resolveCapturePolicy({ capture: { selection_change: false } })).toEqual({
      ...DEFAULT_CAPTURE_POLICY,
      selection_change: false,
    });
  });

  it('falls back to the default for a non-boolean value', () => {
    expect(resolveCapturePolicy({ capture: { terminal: 'off' } as never })).toEqual(
      DEFAULT_CAPTURE_POLICY,
    );
  });

  it('honours every boolean knob turned off', () => {
    expect(
      resolveCapturePolicy({
        capture: {
          selection_change: false,
          focus_change: false,
          terminal: false,
          cell_execute: false,
        },
      }),
    ).toEqual({
      selection_change: false,
      focus_change: false,
      terminal: false,
      cell_execute: false,
      heartbeat_interval_ms: 30_000,
    });
  });

  it('ignores unknown capture keys', () => {
    expect(
      resolveCapturePolicy({ capture: { future_signal: true, selection_change: false } as never }),
    ).toEqual({ ...DEFAULT_CAPTURE_POLICY, selection_change: false });
  });

  it('ignores a retired doc_open_close key rather than resurrecting the knob', () => {
    // doc_open_close was removed in the 2.0 spec revision: doc.open carries the
    // reconstruction seed, so it is floor. A manifest still carrying the key is
    // just an unknown key — it must not reappear on the resolved policy, and it
    // must not switch doc.open/doc.close off.
    const resolved = resolveCapturePolicy({ capture: { doc_open_close: false } as never });
    expect(resolved).toEqual(DEFAULT_CAPTURE_POLICY);
    expect(resolved).not.toHaveProperty('doc_open_close');
    expect(isEventKindCaptured('doc.open', resolved)).toBe(true);
    expect(isEventKindCaptured('doc.close', resolved)).toBe(true);
  });

  it('ignores a retired inline_content key rather than resurrecting the knob', () => {
    // inline_content was removed for the same reason doc_open_close was: its
    // absence degraded correctness rather than detail. `internal_move` needs the
    // paste content to DOWNGRADE a large_paste flag — that is how the system
    // recognises a student relocating their own code. With the content stripped
    // the exculpatory check cannot run and a legitimate self-relocation keeps
    // full severity on a flag used in academic-integrity proceedings. A course
    // must not be able to make the system more likely to falsely accuse its own
    // students.
    const resolved = resolveCapturePolicy({ capture: { inline_content: false } as never });
    expect(resolved).toEqual(DEFAULT_CAPTURE_POLICY);
    expect(resolved).not.toHaveProperty('inline_content');
    // Both content-carrying kinds are floor and stay captured regardless.
    expect(isEventKindCaptured('paste', resolved)).toBe(true);
    expect(isEventKindCaptured('fs.external_change', resolved)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// resolveCapturePolicy — heartbeat clamping
// ---------------------------------------------------------------------------

describe('resolveCapturePolicy heartbeat clamping', () => {
  it('clamps to [5000, 120000]', () => {
    expect(HEARTBEAT_INTERVAL_MIN_MS).toBe(5_000);
    expect(HEARTBEAT_INTERVAL_MAX_MS).toBe(120_000);
  });

  it.each([
    ['below the floor', 1_000, 5_000],
    ['at the floor', 5_000, 5_000],
    ['inside the range', 45_000, 45_000],
    ['at the ceiling', 120_000, 120_000],
    ['above the ceiling', 999_999, 120_000],
    ['zero', 0, 5_000],
    ['negative', -1, 5_000],
  ])('%s: %d resolves to %d', (_label, input, expected) => {
    expect(resolveCapturePolicy({ capture: { heartbeat_interval_ms: input } })).toEqual({
      ...DEFAULT_CAPTURE_POLICY,
      heartbeat_interval_ms: expected,
    });
  });

  it.each([NaN, Infinity, -Infinity])(
    'falls back to the default (not the floor) for the non-finite value %j',
    (value) => {
      expect(
        resolveCapturePolicy({ capture: { heartbeat_interval_ms: value } }).heartbeat_interval_ms,
      ).toBe(30_000);
    },
  );

  it('falls back to the default for a non-number', () => {
    expect(
      resolveCapturePolicy({ capture: { heartbeat_interval_ms: '10000' } as never })
        .heartbeat_interval_ms,
    ).toBe(30_000);
  });
});

// ---------------------------------------------------------------------------
// The hard floor
// ---------------------------------------------------------------------------

describe('the hard floor', () => {
  it('is disjoint from the policy-gated set: no kind is both floor and gated', () => {
    const gated = Object.keys(POLICY_GATED_EVENT_KINDS);
    for (const kind of FLOOR_EVENT_KINDS) {
      expect(gated).not.toContain(kind);
    }
  });

  it('cannot be switched off: no capture key resolves to a gate for a floor kind', () => {
    // The stated property of the schema, exercised rather than asserted
    // structurally: drive every combination of every boolean knob and confirm no
    // floor kind ever reads as uncaptured.
    const knobs = ['selection_change', 'focus_change', 'terminal', 'cell_execute'] as const;
    for (let mask = 0; mask < 1 << knobs.length; mask++) {
      const capture: Record<string, boolean> = {};
      knobs.forEach((knob, i) => {
        capture[knob] = (mask & (1 << i)) !== 0;
      });
      const policy = resolveCapturePolicy({ capture });
      for (const kind of FLOOR_EVENT_KINDS) {
        expect(isEventKindCaptured(kind, policy), `${kind} under mask ${mask}`).toBe(true);
      }
    }
  });

  it('covers every event kind exactly once between floor and gated (compile-time)', () => {
    type Covered = (typeof FLOOR_EVENT_KINDS)[number] | keyof typeof POLICY_GATED_EVENT_KINDS;
    type Mutual<A, B> = [A] extends [B]
      ? [B] extends [A]
        ? true
        : { missing_from_A: Exclude<B, A> }
      : { extra_in_A: Exclude<A, B> };
    // If a new event kind is added to EventKindMap without deciding whether it is
    // floor or policy-gated, this assignment stops compiling.
    const coverage: Mutual<Covered, EventKind> = true;
    expect(coverage).toBe(true);
  });

  it('lists the kinds validation checks 3–8 depend on', () => {
    for (const kind of [
      'session.start',
      'session.end',
      'session.heartbeat',
      'doc.change',
      'doc.save',
      'paste',
      'fs.external_change',
      'chain.broken',
    ] as const) {
      expect(FLOOR_EVENT_KINDS).toContain(kind);
    }
  });

  it('keeps session.heartbeat on the floor — only its interval is tunable', () => {
    expect(FLOOR_EVENT_KINDS).toContain('session.heartbeat');
    expect(Object.keys(POLICY_GATED_EVENT_KINDS)).not.toContain('session.heartbeat');
  });

  it('keeps doc.open and doc.close on the floor — doc.open is the reconstruction seed', () => {
    // The rule the floor is drawn by: what reconstruction and validation DEPEND
    // on, not what is privacy-sensitive. DocOpenPayload.content seeds
    // reconstruct-file, so a knob switching it off would break file
    // reconstruction, replay, and the Source tab for a whole cohort — silently.
    // doc.close follows it because a payload of `{ path }` is surface for nothing.
    expect(FLOOR_EVENT_KINDS).toContain('doc.open');
    expect(FLOOR_EVENT_KINDS).toContain('doc.close');
    expect(Object.keys(POLICY_GATED_EVENT_KINDS)).not.toContain('doc.open');
    expect(Object.keys(POLICY_GATED_EVENT_KINDS)).not.toContain('doc.close');
  });
});

// ---------------------------------------------------------------------------
// isEventKindCaptured
// ---------------------------------------------------------------------------

describe('isEventKindCaptured', () => {
  const allOff: CapturePolicy = {
    selection_change: false,
    focus_change: false,
    terminal: false,
    cell_execute: false,
    heartbeat_interval_ms: 5_000,
  };

  it('keeps every floor kind captured even with every knob off', () => {
    for (const kind of FLOOR_EVENT_KINDS) {
      expect(isEventKindCaptured(kind, allOff)).toBe(true);
    }
  });

  it.each([
    ['selection.change', 'selection_change'],
    ['focus.change', 'focus_change'],
    ['terminal.open', 'terminal'],
    ['terminal.command', 'terminal'],
    ['cell.execute', 'cell_execute'],
    ['cell.outputs_clear', 'cell_execute'],
  ] as const)('gates %s on %s', (kind, gate) => {
    expect(isEventKindCaptured(kind, allOff)).toBe(false);
    expect(isEventKindCaptured(kind, { ...allOff, [gate]: true })).toBe(true);
  });

  it('gates exactly the six kinds in POLICY_GATED_EVENT_KINDS and nothing else', () => {
    // The gated set is the complete list of what a course can switch off. Pinning
    // it here means removing a knob (or adding one) has to be a deliberate edit
    // to this expectation, not a silent widening of what a course may disable.
    expect(Object.keys(POLICY_GATED_EVENT_KINDS).sort()).toEqual([
      'cell.execute',
      'cell.outputs_clear',
      'focus.change',
      'selection.change',
      'terminal.command',
      'terminal.open',
    ]);
  });
});

// ---------------------------------------------------------------------------
// resolveEnrollmentPolicy
// ---------------------------------------------------------------------------

describe('resolveEnrollmentPolicy', () => {
  it('defaults to required — every manifest in existence carries no key and means "required"', () => {
    expect(DEFAULT_ENROLLMENT_POLICY).toEqual({ required: true });
  });

  it('resolves an absent block to required', () => {
    expect(resolveEnrollmentPolicy(undefined)).toEqual({ required: true });
  });

  it('resolves a block with no `enrollment` key to required', () => {
    expect(resolveEnrollmentPolicy({ capture: { terminal: false } })).toEqual({ required: true });
  });

  it('resolves an `enrollment` object with no `required` key to required', () => {
    expect(resolveEnrollmentPolicy({ enrollment: {} })).toEqual({ required: true });
  });

  it('honours an explicit false — the whole point of the key', () => {
    expect(resolveEnrollmentPolicy({ enrollment: { required: false } })).toEqual({
      required: false,
    });
  });

  it('honours an explicit true', () => {
    expect(resolveEnrollmentPolicy({ enrollment: { required: true } })).toEqual({ required: true });
  });

  it('is independent of the capture block — a course may set one and not the other', () => {
    expect(
      resolveEnrollmentPolicy({
        capture: { selection_change: false },
        enrollment: { required: false },
      }),
    ).toEqual({ required: false });
    expect(resolveCapturePolicy({ enrollment: { required: false } })).toEqual(
      DEFAULT_CAPTURE_POLICY,
    );
  });

  // Malformed input resolves to REQUIRED, not to false. A course that wrote
  // garbage here has not said "stop asking my students to enrol", and the safe
  // reading of nonsense is the status quo.
  it.each([
    ['a string', { enrollment: 'no' }],
    ['a number', { enrollment: 0 }],
    ['null', { enrollment: null }],
    ['an array', { enrollment: [] }],
    ['a non-boolean `required`', { enrollment: { required: 'false' } }],
    ['a null `required`', { enrollment: { required: null } }],
    ['a numeric `required`', { enrollment: { required: 0 } }],
  ])('resolves %s to required', (_label, block) => {
    expect(resolveEnrollmentPolicy(block)).toEqual({ required: true });
  });

  it.each([
    ['a string block', 'nope'],
    ['a null block', null],
    ['an array block', []],
    ['a numeric block', 7],
  ])('resolves %s to required', (_label, block) => {
    expect(resolveEnrollmentPolicy(block)).toEqual({ required: true });
  });

  it('returns a fresh object each call — callers must not share mutable state', () => {
    const a = resolveEnrollmentPolicy(undefined);
    const b = resolveEnrollmentPolicy(undefined);
    expect(a).not.toBe(b);
    expect(a).not.toBe(DEFAULT_ENROLLMENT_POLICY);
  });
});
