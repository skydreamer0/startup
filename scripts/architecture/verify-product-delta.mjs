// Compares committed deployment sources. Named cases are references, not execution receipts.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const productBase = '21be453606b8c0a4583bd8f6f2709ad970877f60';
const plan = 'systems/enterprise-admin/infrastructure/plans/architecture-v2/ar01-product-delta.json';
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
const entries = output => output.split('\0').filter(Boolean);
const packageRoot = 'systems/enterprise-admin/';

export function isProductSource(file) {
  if (file.startsWith('scripts/ocr-evaluation/')) return !file.includes('/tests/') && file.endsWith('.py');
  if (!file.startsWith(packageRoot)) return false;
  const name = file.slice(packageRoot.length);
  if (/(^|\/)(__tests__|e2e|tests|coverage)\//.test(name)
    || /\.(test|spec)\.[^/]+$|\.md$/i.test(name)) return false;
  // Backend scripts include operational CLIs and the native verification drivers.
  return /^(backend|admin-ui|pos-ui|packages|local-print-agent|nginx)\//.test(name)
    || !name.includes('/');
}

export function verifyDelta(groups, actual, readCase) {
  const expected = new Map();
  for (const group of groups) {
    if (!Number.isInteger(group.issue) || group.issue < 1 || !group.owner?.trim() || !group.effect?.trim() || !group.tests?.length || !Object.keys(group.files ?? {}).length) {
      throw Error('Each change needs its issue, owner, effect, files and named tests');
    }
    for (const [file, blob] of Object.entries(group.files)) {
      if (!isProductSource(file) || expected.has(file) || (blob !== null && !/^(100644|100755|120000):[0-9a-f]{40}$/.test(blob))) {
        throw Error(`Invalid or duplicate changed source: ${file}`);
      }
      expected.set(file, blob);
    }
    for (const [file, title, casesFile] of group.tests) {
      if (!title?.trim()) throw Error(`Invalid named case: ${file}`);
      const source = readCase(file);
      if (casesFile) {
        if (!file.endsWith('.spec.ts') || casesFile !== path.posix.join(path.posix.dirname(file), 'cases.mjs')) throw Error(`Invalid case catalog: ${casesFile}`);
        const names = [...readCase(casesFile).matchAll(/^\s*'([^']+)',\s*$/gm)].map(match => match[1]);
        const index = names.indexOf(title);
        if (index < 0 || !source.includes("import { expectedCases as names } from './cases.mjs'")
          || !source.includes(`test(names[${index}],`)) throw Error(`Missing named case: ${file} / ${title}`);
      } else if (/^systems\/enterprise-admin\/backend\/scripts\/[a-z0-9-]+\.mjs$/.test(file)) {
        if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(title) || !source.includes('async function ' + title + '(')
          || !source.includes('await ' + title + '(')) throw Error(`Missing native driver case: ${file} / ${title}`);
      } else {
        if (!/\.(test|spec)\.(?:[cm]?js|[tj]sx?)$/.test(file)) throw Error(`Invalid named case: ${file}`);
        const titles = [...source.matchAll(/\b(?:it|test)\(\s*(['"`])([^\r\n]*?)\1\s*,/g)];
        if (!titles.some(match => match[2] === title)) throw Error(`Missing named case: ${file} / ${title}`);
      }
    }
  }
  for (const file of new Set([...actual.keys(), ...expected.keys()])) {
    if (!actual.has(file) || !expected.has(file) || actual.get(file) !== expected.get(file)) {
      throw Error(`Unreviewed or stale changed source: ${file}`);
    }
  }
  return { files: actual.size, groups: groups.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const ar02 = args[0] === '--ar02';
    if (ar02) args.shift();
    const [flag, subject, ...rest] = args;
    const base = ar02 ? '94d9f0aecd80d91fbd684d6dd8c275831be84d49' : productBase;
    const ledger = ar02 ? plan.replace('ar01-product', 'ar02-product') : plan;
    if (rest.length || (flag !== undefined && (flag !== '--subject' || !/^[0-9a-f]{40}$/.test(subject)))) {
      throw Error('Usage: node scripts/architecture/verify-product-delta.mjs [--ar02] [--subject FULL_COMMIT_SHA]');
    }
    const ledgerHead = git('rev-parse', 'HEAD').trim();
    const head = git('rev-parse', '--verify', (subject ?? ledgerHead) + '^{commit}').trim();
    git('merge-base', '--is-ancestor', base, head);
    const changed = entries(git('diff', '--name-only', '--no-renames', '-z', base, head)).filter(isProductSource);
    const files = new Map(entries(git('ls-tree', '-r', '-z', head)).map(row => {
      const separator = row.indexOf('\t');
      const [mode, , object] = row.slice(0, separator).split(' ');
      return [row.slice(separator + 1), mode + ':' + object];
    }));
    const actual = new Map(changed.map(file => [file, files.get(file) ?? null]));
    const groups = JSON.parse(git('show', `${ledgerHead}:${ledger}`));
    const counts = verifyDelta(groups, actual, file => git('show', `${head}:${file}`));
    console.log(JSON.stringify({ result: 'PASS', productBase: base, head, ledgerHead, ...counts, runtimeTests: 'NOT_RUN' }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
