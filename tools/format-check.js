/**
 * CI check: every file is exactly what `npm run format` produces.
 *
 * `npm run format` runs Prettier, then `eslint --fix` (which restores the blank lines after
 * functions that Prettier collapses). `prettier --check` alone would therefore always fail, so this
 * script applies the same two steps in memory (Prettier, then only the blank-line rule) and reports
 * files whose content differs.
 */
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { Linter } from 'eslint';
import * as prettier from 'prettier';
import tseslint from 'typescript-eslint';
import blankLines from './eslint/blank-lines-after-functions.js';

const ROOTS = ['apps/server', 'apps/mcp', 'tools', 'infra/deploy/nginx'];
const SCRIPT = /\.(?:[cm]?[jt]s)$/u;

const linter = new Linter({ configType: 'flat' });
const lintConfig = [
  {
    files: ['**/*.{js,mjs,cjs,ts,mts,cts}'],
    languageOptions: { parser: tseslint.parser, sourceType: 'module' },
    plugins: { mipaas: { rules: { 'blank-lines-after-functions': blankLines } } },
    rules: { 'mipaas/blank-lines-after-functions': ['error', { count: 2 }] },
  },
];

function listFiles() {
  const out = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...ROOTS],
    {
      encoding: 'utf8',
    },
  );
  return out.split('\n').filter(Boolean);
}


async function expected(file, source) {
  const info = await prettier.getFileInfo(file, { ignorePath: '.prettierignore' });
  if (info.ignored || !info.inferredParser) {
    return source;
  }
  const options = (await prettier.resolveConfig(file)) ?? {};
  const formatted = await prettier.format(source, { ...options, filepath: file });
  if (!SCRIPT.test(file)) {
    return formatted;
  }
  return linter.verifyAndFix(formatted, lintConfig, { filename: file }).output;
}


async function main() {
  const failures = [];
  for (const file of listFiles()) {
    const source = await readFile(file, 'utf8');
    if ((await expected(file, source)) !== source) {
      failures.push(file);
    }
  }
  if (failures.length > 0) {
    process.stderr.write(`Not formatted (run "npm run format"):\n  ${failures.join('\n  ')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write('All files are formatted.\n');
}


await main();
