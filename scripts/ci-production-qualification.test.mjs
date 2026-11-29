import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';

const workflow = readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8');
const block = workflow.split('- name: Classify production qualification scope for CI\n')[1]?.split('      - name: Install Foundry')[0];
assert(block, 'production CI scope block exists');
const code = block.match(/node --input-type=module <<'NODE'\n([\s\S]*?)\n          NODE/)?.[1].replace(/^          /gm, '');
assert(code, 'exercise exact inline workflow code, not an independent copy');
const diffError = 'Candidate differs from the tested source. Freeze the combined candidate and requalify; do not rewrite evidence to clear this gate.';
const quality = ['.github/workflows/dev-github-quality-loop.yml', 'scripts/dev-github-quality-loop.mjs', 'scripts/dev-github-quality-loop.test.mjs'];

function fixture({ files = quality, untracked = [], errors = [diffError], evidenceChanged = false, missingBase = false, rename = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'inshell-ci-scope-'));
  const write = (file, value) => { mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); writeFileSync(path.join(dir, file), value); };
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
  try {
    git('init', '--quiet');
    git('config', 'user.name', 'Offline fixture'); git('config', 'user.email', 'fixture@example.invalid');
    for (const file of [...quality, '.github/workflows/test.yml',
      'apps/home/src/App.tsx', '.github/workflows/deploy-pages.yml', 'pnpm-lock.yaml']) write(file, 'baseline\n');
    write('apps/home/src/App.tsx', 'shipping app baseline\n');
    write('scripts/check-release-evidence.mjs', `export const EVIDENCE_PATH='release-evidence/thought-canaries.json';\nexport const checkReleaseEvidence=()=>JSON.parse(process.env.CI_SCOPE_FIXTURE_ERRORS);\n`);
    write('release-evidence/thought-canaries.json', '{}\n');
    git('add', '.'); git('commit', '--quiet', '-m', 'fixture source');
    const source = git('rev-parse', 'HEAD');
    write('release-evidence/thought-canaries.json', JSON.stringify({ candidateCommit: source }) + '\n');
    git('add', '.'); git('commit', '--quiet', '-m', 'fixture evidence');
    const base = git('rev-parse', 'HEAD');
    for (const file of files) write(file, 'changed\n');
    if (evidenceChanged) write('release-evidence/thought-canaries.json', JSON.stringify({ candidateCommit: source, changed: true }) + '\n');
    for (const file of untracked) write(file, 'new\n');
    if (rename) git('mv', 'apps/home/src/App.tsx', 'scripts/ci-production-qualification.test.mjs');
    const renameStatus = rename ? git('diff', '--find-renames', '--name-status', source, '--', '.', ':(exclude)release-evidence/thought-canaries.json') : null;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: dir, encoding: 'utf8', timeout: 15000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', CI_SCOPE_FIXTURE_ERRORS: JSON.stringify(errors),
        GITHUB_OUTPUT: path.join(dir, '.git', 'scope-output'),
        ...(missingBase ? {} : { PRODUCTION_CI_BASE_REF: base }) } });
    assert.equal(result.error, undefined);
    return Object.assign(result, { renameStatus, outputs: existsSync(path.join(dir, '.git', 'scope-output')) ? readFileSync(path.join(dir, '.git', 'scope-output'), 'utf8') : '' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('existing valid shipping evidence retains the ordinary qualification path', () => {
  const r = fixture({ files: [], errors: [] });
  assert.equal(r.status, 0); assert.match(r.stdout, /existing real-Agent evidence passed/);
  assert.equal(r.outputs, 'scope=shipping-qualified\n');
});
test('the exact three quality-tool changes are CI-only, never shipping qualification', () => {
  const r = fixture(); assert.equal(r.status, 0); assert.match(r.stdout, /NOT shipping-source qualification/);
  assert.equal(r.outputs, 'scope=internal-tooling-only\n');
});
test('the reviewed CI classifier and its own test can be checked without changing shipping evidence', () => {
  const r = fixture({ files: [...quality, '.github/workflows/test.yml', 'scripts/ci-production-qualification.test.mjs',
    'apps/home/public/docs/agent-index.json', 'apps/home/public/docs/source-lock.json'] });
  assert.equal(r.status, 0); assert.match(r.stdout, /unchanged strict check:release-evidence/);
});
test('generated Agent metadata does not become a standalone documentation exception', () => {
  const r = fixture({ files: [...quality, 'apps/home/public/docs/agent-index.json', 'apps/home/public/docs/source-lock.json'] });
  assert.notEqual(r.status, 0);
});
for (const file of ['apps/home/src/App.tsx', 'apps/home/src/content/docs.ts', 'apps/home/public/docs/content.json',
  '.github/workflows/deploy-pages.yml', 'pnpm-lock.yaml', 'scripts/check-release-evidence.mjs']) {
  test(`${file} cannot inherit an internal-tooling classification`, () => {
    const r = fixture({ files: [...quality, file] }); assert.notEqual(r.status, 0);
  });
}
test('changed native evidence cannot be rebound through a tooling classification', () => {
  assert.notEqual(fixture({ evidenceChanged: true }).status, 0);
});
test('missing comparison base fails closed', () => { assert.notEqual(fixture({ missingBase: true }).status, 0); });
test('an untracked App file fails closed', () => { assert.notEqual(fixture({ untracked: ['apps/home/src/new-runtime.ts'] }).status, 0); });
test('a real shipping-file rename to an allowed new tooling path cannot hide its deletion', () => {
  const r = fixture({ rename: true });
  assert.match(r.renameStatus, /R100\s+apps\/home\/src\/App\.tsx\s+scripts\/ci-production-qualification.test.mjs/);
  assert.notEqual(r.status, 0);
});
test('invalid evidence or missing history cannot be masked by a source-diff classification', () => {
  assert.notEqual(fixture({ errors: ['Candidate history unavailable'] }).status, 0);
  assert.notEqual(fixture({ errors: [diffError, 'Invalid evidence'] }).status, 0);
});
test('a source-diff error with no actual tooling difference cannot pass', () => { assert.notEqual(fixture({ files: [] }).status, 0); });
test('deployment gates remain strict and the required build still runs normal checks', () => {
  const deploy = readFileSync(new URL('../.github/workflows/deploy-pages.yml', import.meta.url), 'utf8');
  assert.equal((deploy.match(/run: pnpm run check:release-evidence/g) || []).length, 2);
  assert.match(workflow, /run: node --test scripts\/ci-production-qualification.test.mjs/);
  assert.match(workflow, /run: pnpm run build:home/); assert.match(workflow, /run: pnpm run build:thought/);
  assert(workflow.indexOf('run: pnpm run docs:check') < workflow.indexOf('- name: Classify production qualification scope for CI'));
  assert.match(block, /id: production_scope/);
  assert.match(block, /steps\.production_scope\.outputs\.scope != 'internal-tooling-only'/);
  assert.match(block, /run: pnpm run check:release-evidence/);
  assert.doesNotMatch(block, /continue-on-error|\|\| true/);
});
