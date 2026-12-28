import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { changedFiles, checkBranch, isCheckedFile, syntaxErrors } from './syntax-check.ts';

describe('syntaxErrors', () => {
  it('finds nothing in valid TS, TSX and JS', () => {
    expect(syntaxErrors('a.ts', 'const x: number = 1;\nexport { x };\n')).toEqual([]);
    expect(syntaxErrors('a.tsx', 'export const A = () => <div className="a">hi</div>;\n')).toEqual(
      [],
    );
    expect(syntaxErrors('a.mjs', "import fs from 'node:fs';\nexport default fs;\n")).toEqual([]);
  });

  it('catches a real line break inside a single-quoted string (the #46 bug)', () => {
    const source =
      "export const nodes = {\n  v8: { body: 'first paragraph\n\nsecond paragraph' },\n};\n";
    const errors = syntaxErrors('analysis.ts', source);
    // TypeScript reports it where the line ends, just after "first paragraph".
    expect(errors[0]).toEqual({ line: 2, column: 31, message: 'Unterminated string literal.' });
  });

  it('accepts the same text with the break escaped', () => {
    const source =
      "export const nodes = { v8: { body: 'first paragraph\\n\\nsecond paragraph' } };\n";
    expect(syntaxErrors('analysis.ts', source)).toEqual([]);
  });

  it('parses .tsx as TSX, so JSX is not an error there but is in .ts', () => {
    const jsx = 'export const A = () => <div>hi</div>;\n';
    expect(syntaxErrors('a.tsx', jsx)).toEqual([]);
    expect(syntaxErrors('a.ts', jsx).length).toBeGreaterThan(0);
  });
});

describe('isCheckedFile', () => {
  it('takes TS and JS sources and nothing else', () => {
    for (const f of [
      'a.ts',
      'a.tsx',
      'a.mts',
      'a.cts',
      'a.js',
      'a.mjs',
      'a.cjs',
      'a.jsx',
      'A.TS',
    ]) {
      expect(isCheckedFile(f), f).toBe(true);
    }
    for (const f of ['a.json', 'a.md', 'a.dot', 'a.css', 'Makefile', 'a.d']) {
      expect(isCheckedFile(f), f).toBe(false);
    }
  });
});

describe('against a git repository', () => {
  let repo: string;
  const run = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: repo,
      encoding: 'utf8',
    });
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };

  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'syntax-check-'));
    run('init', '-q', '-b', 'main');
    run('config', 'core.autocrlf', 'false');
    write('src/kept.ts', 'export const kept = 1;\n');
    write('src/removed.ts', 'export const removed = 1;\n');
    write('README.md', '# r\n');
    run('add', '-A');
    run('commit', '-q', '-m', 'base');

    // A branch that breaks one file, adds a good one, deletes one and edits a non-TS file.
    run('switch', '-q', '-c', 'feature');
    write('src/kept.ts', "export const kept = 'oops\n';\n");
    write('src/added.tsx', 'export const A = () => <b>ok</b>;\n');
    run('rm', '-q', 'src/removed.ts');
    write('README.md', '# changed\n');
    run('add', '-A');
    run('commit', '-q', '-m', 'feature');

    // Back on main, the working tree gets an uncommitted break and an untracked file.
    run('switch', '-q', 'main');
    write('src/removed.ts', 'export const removed = (;\n');
    write('src/new.mjs', 'export default 1;\n');
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('lists a branch’s added and modified TS/JS files, not deleted or other files', () => {
    expect(changedFiles(repo, 'main', 'feature')).toEqual(['src/added.tsx', 'src/kept.ts']);
  });

  it('reads a branch’s files from its commit, whatever is checked out', () => {
    const reports = checkBranch(repo, 'main', 'feature');
    expect(reports.map((r) => [r.file, r.errors.length > 0])).toEqual([
      ['src/added.tsx', false],
      ['src/kept.ts', true],
    ]);
    expect(reports[1]!.errors[0]).toMatchObject({
      line: 1,
      message: 'Unterminated string literal.',
    });
  });

  it('checks the working tree from disk, including uncommitted and untracked files', () => {
    const reports = checkBranch(repo, 'HEAD', null);
    expect(reports.map((r) => [r.file, r.errors.length > 0])).toEqual([
      ['src/new.mjs', false],
      ['src/removed.ts', true],
    ]);
  });
});
