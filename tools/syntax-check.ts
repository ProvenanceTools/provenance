/**
 * syntax-check — parse every TS/JS file a branch changes and report syntax errors.
 *
 * Pull requests from forks get no CI, so a branch can be pushed that does not even
 * parse. (It happened: a shell heredoc turned a `\n\n` escape into a real line
 * break inside a single-quoted string, and the analyzer stopped compiling.) This
 * is the cheap check to run before pushing. It only PARSES, which takes seconds and
 * needs no build or install. It is not a typecheck: `npm run typecheck` is still
 * the real gate.
 *
 * Usage (from the repo root):
 *
 *   npm run check:syntax
 *       Files changed between origin/main and the working tree, read from disk,
 *       so uncommitted edits are checked too.
 *
 *   npm run check:syntax -- <branch> [<branch> …]
 *       Files each branch changes since its merge base with origin/main, read
 *       from the branch's commit (nothing is checked out).
 *
 *   --base <ref>   compare against <ref> instead of origin/main.
 *
 * Exits 1 if any file has a syntax error, 2 on bad usage or a git failure.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export type ParseError = { line: number; column: number; message: string };

const SCRIPT_KINDS: Readonly<Record<string, ts.ScriptKind>> = {
  '.ts': ts.ScriptKind.TS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
};

/** Whether `file` is one this tool parses, by extension. */
export function isCheckedFile(file: string): boolean {
  return path.extname(file).toLowerCase() in SCRIPT_KINDS;
}

/** Syntax errors in `source`, parsed as the language its file name implies. 1-based positions. */
export function syntaxErrors(fileName: string, source: string): ParseError[] {
  const kind = SCRIPT_KINDS[path.extname(fileName).toLowerCase()] ?? ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  // `parseDiagnostics` is internal to the compiler API (it is not on the public
  // SourceFile type), but it is exactly the parser's own error list, which is
  // all this tool wants: no program, no type information, no lib files.
  const diagnostics = (sf as unknown as { parseDiagnostics: readonly ts.Diagnostic[] })
    .parseDiagnostics;
  return diagnostics.map((d) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(d.start ?? 0);
    return {
      line: line + 1,
      column: character + 1,
      message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
    };
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
}

function lines(out: string): string[] {
  return out.split('\n').filter((l) => l !== '');
}

/**
 * Checked files `branch` adds or modifies since its merge base with `base`, or,
 * with `branch` null, that the working tree adds or modifies relative to `base`.
 * Deleted files are skipped: there is nothing left to parse.
 */
export function changedFiles(cwd: string, base: string, branch: string | null): string[] {
  const range = branch === null ? [base] : [`${base}...${branch}`];
  const changed = lines(git(cwd, ['diff', '--name-only', '--diff-filter=AMR', ...range, '--']));
  if (branch === null) {
    // Brand-new files the user has not `git add`ed yet.
    changed.push(...lines(git(cwd, ['ls-files', '--others', '--exclude-standard'])));
  }
  return [...new Set(changed)].filter(isCheckedFile).sort();
}

export type FileReport = { file: string; errors: ParseError[] };

/** Parse each changed file, read from `branch`'s commit, or from disk when `branch` is null. */
export function checkBranch(cwd: string, base: string, branch: string | null): FileReport[] {
  return changedFiles(cwd, base, branch).map((file) => {
    const source =
      branch === null
        ? readFileSync(path.join(cwd, file), 'utf8')
        : git(cwd, ['show', `${branch}:${file}`]);
    return { file, errors: syntaxErrors(file, source) };
  });
}

function main(argv: string[]): number {
  let base = 'origin/main';
  const branches: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--base') {
      const next = argv[++i];
      if (next === undefined) {
        console.error('--base needs a ref');
        return 2;
      }
      base = next;
    } else if (arg === '--help' || arg === '-h') {
      console.log('usage: npm run check:syntax -- [--base <ref>] [<branch> …]');
      return 0;
    } else {
      branches.push(arg);
    }
  }

  const cwd = process.cwd();
  let failed = false;
  for (const branch of branches.length > 0 ? branches : [null]) {
    const label = branch ?? 'working tree';
    let reports: FileReport[];
    try {
      reports = checkBranch(cwd, base, branch);
    } catch (err) {
      console.error(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
    const bad = reports.filter((r) => r.errors.length > 0);
    console.log(
      `${bad.length > 0 ? 'FAIL' : 'ok  '} ${label} (${reports.length} files vs ${base})`,
    );
    for (const { file, errors } of bad) {
      // Only the first error is reliable: once the parser has lost its place (say,
      // in an unterminated string), what follows is mostly a cascade of the same one.
      const [first] = errors;
      const more = errors.length > 1 ? ` (+${errors.length - 1} more, likely follow-on)` : '';
      console.log(`     ${file}:${first!.line}:${first!.column} ${first!.message}${more}`);
    }
    failed ||= bad.length > 0;
  }
  return failed ? 1 : 0;
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntryPoint) {
  process.exitCode = main(process.argv.slice(2));
}
