import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, rmSync, existsSync, chmodSync, symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
const reviewedPins = [
  ['.github/workflows/security-quality.yml', 'f10892f5a1e9219fcd77e397238b2fd35737542cf5c1fbb94dd423caab5b6748'],
  ['scripts/check-dev-quality-status.mjs', '014990dfef7cc4229d38cc5d39c033c56a590d36716246b0208bdb996b4a37c4'],
  ['scripts/check-dev-quality-status.test.mjs', '04024795719906c85ce4098c8b976ecbd2cf67ddd20ae813e95a30b2c8cf793b'],
];
// Keep runtime/job bytes OUT of the repository test fixtures. Exercise the same
// inline program, substituting only the three pinned digest literals for hashes
// of inert content. Production has no fixture hook or alternate digest source.
const inertGroup = Object.fromEntries(reviewedPins.map(([file]) => [file, `Inert reviewed fixture for ${file}\n`]));
let inertCode = code;
for (const [file, digest] of reviewedPins) {
  assert.equal(inertCode.split(digest).length, 2, 'one exact production digest literal per path');
  inertCode = inertCode.replace(digest, createHash('sha256').update(inertGroup[file]).digest('hex'));
}

function fixture({ files = quality, untracked = [], errors = [diffError], evidenceChanged = false, missingBase = false, rename = false,
  extra = {}, beforeBase = {}, finish, inert = false, mode = 'pr', missingOutput = false } = {}) {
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
    for (const [file, content] of Object.entries(beforeBase)) write(file, content);
    git('add', '.'); git('commit', '--quiet', '-m', 'fixture evidence');
    const base = git('rev-parse', 'HEAD');
    for (const file of files) write(file, 'changed\n');
    if (evidenceChanged) write('release-evidence/thought-canaries.json', JSON.stringify({ candidateCommit: source, changed: true }) + '\n');
    for (const file of untracked) write(file, 'new\n');
    for (const [file, content] of Object.entries(extra)) write(file, content);
    finish?.(dir);
    if (rename) git('mv', 'apps/home/src/App.tsx', 'scripts/ci-production-qualification.test.mjs');
    const renameStatus = rename ? git('diff', '--find-renames', '--name-status', source, '--', '.', ':(exclude)release-evidence/thought-canaries.json') : null;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', inert ? inertCode : code], { cwd: dir, encoding: 'utf8', timeout: 15000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', CI_SCOPE_FIXTURE_ERRORS: JSON.stringify(errors),
        GITHUB_EVENT_NAME: mode === 'pr' ? 'pull_request' : 'push', GITHUB_REF: mode === 'pr' ? 'refs/pull/1/merge' : 'refs/heads/main',
        ...(missingOutput ? {} : { GITHUB_OUTPUT: path.join(dir, '.git', 'scope-output') }),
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
  assert.equal(r.outputs, 'scope=repo-only\n');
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
  assert.match(block, /steps\.production_scope\.outputs\.scope != 'repo-only'/);
  assert.match(block, /run: pnpm run check:release-evidence/);
  assert.doesNotMatch(block, /continue-on-error|\|\| true/);
});

function refused(result) {
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.outputs, /^scope=repo-only$/m);
}
test('real reviewed manifest is the exact sealed three-path group, not a broad exception', () => {
  const manifest = code.match(/const reviewedQuality = new Map\(\[([\s\S]*?)\]\);/)[1];
  const rows = [...manifest.matchAll(/\['([^']+)', '([a-f0-9]{64})'\]/g)].map(match => [match[1], match[2]]);
  assert.deepEqual(rows, reviewedPins);
  assert.doesNotMatch(code, /process\.env\.(?:.*FIXTURE|.*DIGEST|.*ALLOW)/);
  assert.doesNotMatch(workflow, /scope\('internal-tooling-only'\)|scope != 'internal-tooling-only'/);
});
for (const mode of ['pr', 'push']) {
  test(`${mode}: admit refinement only without enabling the queued job`, () => {
    const files = ['.github/workflows/test.yml', 'scripts/ci-production-qualification.test.mjs',
      'apps/home/public/docs/agent-index.json', 'apps/home/public/docs/source-lock.json'];
    assert.equal(fixture({ files, mode }).outputs, 'scope=repo-only\n');
  });
  test(`${mode}: exact inert reviewed group exercises grouped byte validation`, () => {
    assert.equal(fixture({ extra: inertGroup, inert: true, mode }).outputs, 'scope=repo-only\n');
  });
  test(`${mode}: a site revert hidden from shipping delta still fails the PR/push delta`, () => {
    const site = 'apps/home/src/App.tsx';
    refused(fixture({ mode, beforeBase: { [site]: 'different CI base\n' }, inert: true,
      extra: { ...inertGroup, [site]: 'shipping app baseline\n' } }));
  });
}
for (const [file] of reviewedPins) {
  test(`any byte change in reviewed ${file} goes strict`, () => {
    refused(fixture({ extra: { ...inertGroup, [file]: inertGroup[file] + '\n' }, inert: true }));
  });
  test(`missing reviewed ${file} goes strict`, () => {
    refused(fixture({ beforeBase: inertGroup, extra: inertGroup, inert: true,
      finish: dir => rmSync(path.join(dir, file)) }));
  });
  test(`executable reviewed ${file} goes strict even with exact content`, () => {
    refused(fixture({ extra: inertGroup, inert: true, finish: dir => chmodSync(path.join(dir, file), 0o755) }));
  });
}
test('a partial group is refused even if every present file matches', () => {
  refused(fixture({ extra: { [reviewedPins[0][0]]: inertGroup[reviewedPins[0][0]] }, inert: true }));
});
test('a reviewed symlink is refused even when its target has exact content', () => {
  const file = reviewedPins[1][0];
  refused(fixture({ extra: inertGroup, inert: true, finish: dir => {
    const target = path.join(dir, '.git', 'inert-target');
    writeFileSync(target, inertGroup[file]);
    rmSync(path.join(dir, file)); symlinkSync(target, path.join(dir, file));
  } }));
});
test('a directory cannot stand in for a reviewed regular file', () => {
  const file = reviewedPins[1][0];
  refused(fixture({ extra: inertGroup, inert: true, finish: dir => {
    rmSync(path.join(dir, file)); mkdirSync(path.join(dir, file));
  } }));
});
test('all group hashes must actually match the production pins when no inert substitution is used', () => {
  refused(fixture({ extra: inertGroup }));
});
test('mixed and unknown paths cannot inherit the exact group classification', () => {
  refused(fixture({ files: ['apps/home/src/App.tsx'], extra: inertGroup, inert: true }));
  refused(fixture({ untracked: ['scripts/unreviewed-ci.mjs'], extra: inertGroup, inert: true }));
  refused(fixture({ beforeBase: { 'scripts/unknown-shipping.mjs': 'prior shipping delta\n' },
    extra: inertGroup, inert: true }));
});
test('exact group cannot mask invalid evidence or a missing CI base', () => {
  refused(fixture({ extra: inertGroup, inert: true, missingBase: true }));
  refused(fixture({ extra: inertGroup, inert: true, errors: [diffError, 'invalid evidence'] }));
});

// Evaluate the exact authored wiring for canonical emitted outcomes. These are
// inert context values, not a new workflow expression engine or hosted evidence.
const strictStep = block.split('- name: Require reviewed real-agent evidence for shipping CI')[1];
const strictIf = strictStep.match(/if: \$\{\{ (.*?) \}\}/)[1];
const baseIf = block.match(/PRODUCTION_CI_BASE_REF: \$\{\{ (.*?) \}\}/)[1];
const strictFor = (scope, { pull = false, ref = 'refs/heads/main', cancelled = false } = {}) =>
  Function('cancelled', 'github', 'steps', `return (${strictIf});`)(() => cancelled,
    { ref, event: { pull_request: { base: { ref: pull ? 'main' : '' } } } },
    { production_scope: { outputs: { scope } } });
test('main PR uses its base SHA; main push uses before; missing identities retain HEAD fallback', () => {
  const select = Function('github', `return (${baseIf});`);
  assert.equal(select({ event: { pull_request: { base: { sha: 'pr-base' } }, before: 'push-base' } }), 'pr-base');
  assert.equal(select({ event: { pull_request: { base: {} }, before: 'push-base' } }), 'push-base');
  assert.equal(select({ event: { pull_request: { base: {} } } }), 'HEAD');
});
for (const pull of [false, true]) {
  test(`${pull ? 'main PR' : 'main push'}: only canonical repo-only skips the real strict command`, () => {
    const context = { pull, ref: pull ? 'refs/pull/1/merge' : 'refs/heads/main' };
    assert.equal(strictFor('repo-only', context), false);
    for (const output of [undefined, null, '', false, 'shipping-qualified', 'internal-tooling-only', 'repo_only', 'unknown', 'repo-only\n']) {
      assert.equal(strictFor(output, context), true, `strict must run for ${String(output)}`);
    }
    assert.equal(strictFor(undefined, { ...context, cancelled: true }), false);
  });
}
test('strict step runs after classification failure rather than inheriting implicit success', () => {
  assert.match(strictIf, /^!cancelled\(\) &&/);
  assert.match(strictStep, /run: pnpm run check:release-evidence/);
  assert.equal(strictFor(undefined), true);
  assert.equal(strictFor('shipping-qualified'), true);
  assert.equal(strictFor('repo-only', { ref: 'refs/heads/staging' }), false);
});
test('successful classifier with missing output file still cannot bypass the strict command', () => {
  const result = fixture({ missingOutput: true });
  assert.equal(result.status, 0);
  assert.equal(result.outputs, '');
  assert.equal(strictFor(undefined), true);
});
test('invalid classifier evidence responses emit no bypass classification', () => {
  for (const errors of [null, {}, ['unknown error']]) refused(fixture({ errors }));
});
