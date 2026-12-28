/**
 * The staff CLIs must actually run when invoked, on every platform.
 *
 * Each tool guards `main()` so tests can import it without running it. Four of
 * them compared `import.meta.url` with `` `file://${process.argv[1]}` ``, which
 * never matches on Windows (`file:///C:/…` vs `file://C:\…`): the command exited
 * 0, printed nothing and did nothing, so `npm run sign:manifest` could leave a
 * manifest unsigned without a word. These tests run each tool as a real process.
 *
 * Fixing that let `generate-course-keypair`'s main() run on Windows for the first
 * time, which exposed its "never write the private key inside the repo" guard as
 * broken there too (the repo root came out as `C:\C:\…`). Pinned below as well.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function runTool(tool: string, args: string[] = []) {
  const r = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings',
      path.join(REPO_ROOT, 'tools', `${tool}.ts`),
      ...args,
    ],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 },
  );
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

describe('staff CLIs run when invoked', () => {
  it.each([
    'generate-course-keypair',
    'mint-course-cert',
    'mint-institution-cert',
    'sign-manifest',
  ])('%s reports a usage error instead of silently exiting 0', (tool) => {
    const { status, output } = runTool(tool);
    expect(output).toContain(`[${tool}]`);
    expect(status).toBe(1);
  });
});

describe('generate-course-keypair refuses to write the private key inside the repo', () => {
  const lowerDrive = (p: string) => p.replace(/^[A-Z]:/, (d) => d.toLowerCase());
  const insideRepo = [
    ['a file in the repo', path.join(REPO_ROOT, 'tools', '.keygen-guard-probe.json')],
    // A no-op off Windows; on Windows, the same path with the other drive-letter case.
    [
      'the same path, drive letter lowercased',
      lowerDrive(path.join(REPO_ROOT, '.keygen-guard-probe.json')),
    ],
    ['a folder whose name starts with ..', path.join(REPO_ROOT, '..keys', 'course.json')],
  ];

  it.each(insideRepo)('%s', (_label, outPath) => {
    const { status, output } = runTool('generate-course-keypair', [outPath]);
    expect(output).toContain('Refusing to write the private key inside the repo');
    expect(status).toBe(1);
    expect(existsSync(outPath)).toBe(false);
  });

  const outside = mkdtempSync(path.join(tmpdir(), 'keygen-guard-'));
  afterAll(() => rmSync(outside, { recursive: true, force: true }));

  it('still writes a keypair outside the repo', () => {
    const outPath = path.join(outside, 'course.json');
    const { status } = runTool('generate-course-keypair', [outPath]);
    expect(status).toBe(0);
    expect(existsSync(outPath)).toBe(true);
  });
});
