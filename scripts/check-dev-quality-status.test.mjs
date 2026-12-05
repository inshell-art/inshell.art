import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { checkQualityStatus, readArchive, MAX_AGE_SECONDS } from "./check-dev-quality-status.mjs";

const REPO = "inshell-art/inshell.art";
const WORKFLOW = ".github/workflows/dev-github-quality-loop.yml";
const NOW = Date.parse("2026-12-02T12:00:00Z");
const iso = value => new Date(value).toISOString();
const sha = "a".repeat(40);
function zipStatus(status, { member = "status.json", corrupt = false, duplicate = false } = {}) {
  if (corrupt) return Buffer.from("not-a-zip private-fixture-body");
  const directory = mkdtempSync(path.join(tmpdir(), "quality-zip-fixture-"));
  try {
    writeFileSync(path.join(directory, member), typeof status === "string" ? status : JSON.stringify(status));
    execFileSync("zip", ["-q", "report.zip", member], { cwd: directory });
    if (duplicate) {
      writeFileSync(path.join(directory, "Status.json"), "{}");
      execFileSync("zip", ["-q", "report.zip", "Status.json"], { cwd: directory });
    }
    const bytes = readFileSync(path.join(directory, "report.zip"));
    if (duplicate) {
      for (let index = bytes.indexOf("Status.json"); index !== -1; index = bytes.indexOf("Status.json")) bytes.write("status.json", index);
    }
    return bytes;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function fixture(options = {}) {
  const now = options.now ?? NOW;
  const repo = { id: 10, full_name: REPO };
  const run = { id: 501, workflow_id: 90, path: WORKFLOW, head_branch: "main", head_sha: sha,
    repository: repo, head_repository: repo, run_attempt: 1, event: "schedule",
    html_url: `https://github.com/${REPO}/actions/runs/501`, status: "completed", conclusion: "success",
    created_at: iso(now - 120000), run_started_at: iso(now - 100000), updated_at: iso(now - 10000), ...options.run };
  const status = { version: 1, contract: "dev-github-quality-loop-contract", contractVersion: 1,
    repo: REPO, mode: "observe-and-repair", updatedAt: iso(now - 30000),
    ops: { staleAfterSeconds: 1e12 },
    lastRun: { branch: "main", branchHeadSha: "b".repeat(40), workflowRunUrl: run.html_url,
      startedAt: iso(now - 90000), finishedAt: iso(now - 30000), status: "ok",
      checked: ["github_branch_head", "actions", "dependabot", "code_scanning", "secret_scanning"],
      openIssues: [], readErrors: [] } };
  options.status?.(status);
  const bytes = options.bytes || zipStatus(status, options.zip);
  const artifact = { id: 700, name: "dev-github-quality-status", expired: false,
    created_at: iso(now - 20000), updated_at: iso(now - 15000), expires_at: iso(now + 14 * 86400000),
    size_in_bytes: bytes.length, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    workflow_run: { id: 501, repository_id: 10, head_branch: "main", head_sha: sha }, ...options.artifact };
  const calls = [];
  let runReads = 0;
  const api = async (endpoint, binary = false) => {
    calls.push({ endpoint, binary });
    if (options.deny === calls.length) throw new Error("private-token-or-body-must-not-be-retained");
    if (endpoint.endsWith("/workflows/dev-github-quality-loop.yml")) return { id: 90, path: WORKFLOW, state: "active", ...options.workflow };
    if (endpoint.includes("/workflows/90/runs?")) {
      if (options.pages) return options.pages[Number(new URL(`https://fixture.invalid/${endpoint}`).searchParams.get("page")) - 1];
      return { total_count: (options.runs || [run]).length, workflow_runs: options.runs || [run] };
    }
    if (endpoint.endsWith("/runs/501")) return ++runReads === 2 ? { ...run, ...options.finalRun } : run;
    if (endpoint.endsWith("/runs/501/artifacts?per_page=100")) return { total_count: (options.artifacts || [artifact]).length,
      artifacts: options.artifacts || [artifact], ...options.artifactList };
    if (endpoint.endsWith("/artifacts/700/zip") && binary) return options.downloadBytes || bytes;
    throw new Error("Unexpected offline API endpoint");
  };
  return { api, now, calls, run, status, bytes, artifact };
}
async function outcome(options, category, expected = "failed") {
  const f = fixture(options);
  const result = await checkQualityStatus(f);
  assert.equal(result.outcome, expected);
  assert.equal(result.category, category);
  assert(!JSON.stringify(result).includes("private-"));
  assert(f.calls.length <= 7);
  return { ...f, result };
}

test("fresh success pins the exact producer/artifact but allows inspected branch to advance", async () => {
  const { result, calls } = await outcome({}, "fresh-readable", "passed");
  assert.equal(result.producerSourceSha, sha);
  assert.equal(result.inspectedBranchHeadSha, "b".repeat(40));
  assert.equal(result.maxAgeSeconds, 129600);
  assert.equal(calls.length, 6);
  assert.equal(calls.filter(call => call.binary).length, 1);
  assert(calls.every(call => !/status=completed|paginate|dispatches/.test(call.endpoint)));
});
test("fresh blocked findings, including old guard/self failures, pass evidence completeness without quality clearance", async () => {
  const { result } = await outcome({ status: s => {
    s.lastRun.status = "blocked";
    s.lastRun.openIssues = [{ kind: "github_actions", summary: "prior guard failure" }, { kind: "dependabot" }];
  } }, "fresh-findings-only", "passed");
  assert.equal(result.findingCount, 2);
  assert.equal(result.reportStatus, "blocked");
  assert.match(result.meaning, /not repo-quality/);
});
for (const conclusion of ["failure", "cancelled", "timed_out", "neutral", "skipped", "action_required"]) {
  test(`newest ${conclusion} cannot be masked by older success`, async () => {
    const older = fixture().run;
    const newer = { ...older, id: 502, html_url: `https://github.com/${REPO}/actions/runs/502`, created_at: iso(NOW - 90000), conclusion };
    const result = await checkQualityStatus({ ...fixture(), api: async endpoint => {
      if (endpoint.endsWith("/workflows/dev-github-quality-loop.yml")) return { id: 90, path: WORKFLOW, state: "active" };
      if (endpoint.includes("/workflows/90/runs?")) return { total_count: 2, workflow_runs: [newer, older] };
      if (endpoint.endsWith("/runs/502")) return { ...newer, html_url: `https://github.com/${REPO}/actions/runs/502` };
      throw Error("Must not fetch an older success or artifact");
    } });
    assert.equal(result.category, "producer-unsuccessful");
    assert.equal(result.outcome, "failed");
  });
}
for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) {
  test(`recent ${status} is explicit non-clean pending without waiting or old-report fallback`, async () => {
    const { calls } = await outcome({ run: { status, conclusion: null } }, "producer-pending", "pending");
    assert.equal(calls.length, 3);
  });
}
test("failed producer is rejected before inspecting artifact", async () => {
  const { calls } = await outcome({ run: { conclusion: "failure" } }, "producer-unsuccessful");
  assert.equal(calls.length, 3);
});
test("missing expected producer fails", async () => { await outcome({ runs: [] }, "producer-missing"); });
test("disabled producer fails even if old artifacts exist", async () => { await outcome({ workflow: { state: "disabled_manually" } }, "producer-disabled"); });
test("missing artifact from newest successful run does not fall back", async () => { await outcome({ artifacts: [] }, "artifact-missing"); });
test("duplicate named artifacts fail", async () => {
  const f = fixture(); await outcome({ artifacts: [f.artifact, { ...f.artifact, id: 701 }] }, "artifact-duplicate");
});
for (const artifact of [{ expired: true }, { expires_at: iso(NOW) }, { expires_at: iso(NOW - 1) }]) {
  test(`expired artifact ${JSON.stringify(artifact)} fails`, async () => { await outcome({ artifact }, "artifact-expired"); });
}
test("wrong-run artifact rejected independently of report contents", async () => {
  await outcome({ artifact: { workflow_run: { id: 499, repository_id: 10, head_branch: "main", head_sha: sha } } }, "artifact-identity");
});
test("wrong artifact source SHA fails", async () => {
  await outcome({ artifact: { workflow_run: { id: 501, repository_id: 10, head_branch: "main", head_sha: "c".repeat(40) } } }, "artifact-identity");
});
test("truncated or altered archive fails digest", async () => { await outcome({ downloadBytes: Buffer.from("altered") }, "artifact-digest"); });
test("corrupt archive fails without retaining body", async () => { await outcome({ zip: { corrupt: true } }, "artifact-archive"); });
test("invalid JSON and unexpected member cannot pass", async () => {
  await outcome({ bytes: zipStatus("private-invalid-json") }, "artifact-archive");
  await outcome({ zip: { member: "other.json" } }, "artifact-members");
  await outcome({ zip: { duplicate: true } }, "artifact-members");
});
test("oversized status member is bounded without writing extracted paths", async () => {
  const bytes = zipStatus(" ".repeat(129 * 1024));
  await assert.rejects(readArchive(bytes), /artifact-archive/);
});
for (const [name, change] of [
  ["wrong repo", s => { s.repo = "other/repo"; }],
  ["wrong branch", s => { s.lastRun.branch = "staging"; }],
  ["wrong contract", s => { s.contract = "other"; }],
  ["wrong contract version", s => { s.contractVersion = 2; }],
  ["wrong schema version", s => { s.version = 2; }],
  ["wrong run URL", s => { s.lastRun.workflowRunUrl = `https://github.com/${REPO}/actions/runs/499`; }],
  ["missing inspected head", s => { delete s.lastRun.branchHeadSha; }],
]) test(`${name} report rejected`, async () => { await outcome({ status: change }, "status-identity"); });
for (const surface of ["github_branch_head", "actions", "dependabot", "code_scanning", "secret_scanning"]) {
  test(`missing explicit ${surface} coverage fails`, async () => {
    await outcome({ status: s => { s.lastRun.checked = s.lastRun.checked.filter(x => x !== surface); } }, "required-reads");
  });
}
test("duplicate coverage, malformed issue/error lists, and semantic mismatch fail", async () => {
  await outcome({ status: s => { s.lastRun.checked[0] = "actions"; } }, "required-reads");
  await outcome({ status: s => { s.lastRun.readErrors = {}; } }, "status-shape");
  await outcome({ status: s => { s.lastRun.openIssues = [null]; } }, "status-shape");
  await outcome({ status: s => { s.lastRun.status = "ok"; s.lastRun.openIssues = [{}]; } }, "report-semantics");
});
for (const findings of [false, true]) test(`read errors fail independently of findings=${findings}`, async () => {
  await outcome({ status: s => { s.lastRun.status = "blocked"; s.lastRun.readErrors = [{ error: "private-body" }];
    if (findings) s.lastRun.openIssues = [{}]; } }, "report-read-errors");
});
for (const offset of [-1, 0, 1]) test(`36-hour fixed policy at boundary ${offset}ms ignores report's larger stale policy`, async () => {
  const base = fixture();
  const result = await checkQualityStatus({ ...base, now: NOW - 30000 + MAX_AGE_SECONDS * 1000 + offset });
  assert.equal(result.category, offset > 0 ? "report-stale" : "fresh-readable");
});
for (const [name, change, category] of [
  ["future", s => { s.updatedAt = s.lastRun.finishedAt = iso(NOW + 1); }, "status-window"],
  ["replayed", s => { s.updatedAt = s.lastRun.finishedAt = iso(NOW - 86400000); }, "status-window"],
  ["before run", s => { s.lastRun.startedAt = iso(NOW - 86400000); }, "status-window"],
  ["mismatched update", s => { s.updatedAt = iso(NOW - 40000); }, "status-window"],
  ["invalid timestamp", s => { s.updatedAt = "not-a-date"; }, "invalid-time"],
  ["calendar rollover", s => { s.updatedAt = "2026-02-30T12:00:00Z"; }, "invalid-time"],
]) test(`${name} timing fails`, async () => { await outcome({ status: change }, category); });
test("rerun or status race fails; old-attempt artifact cannot pass", async () => {
  await outcome({ finalRun: { id: 502, html_url: `https://github.com/${REPO}/actions/runs/502` } }, "run-changed");
  await outcome({ finalRun: { run_attempt: 2 } }, "run-changed");
  await outcome({ finalRun: { status: "in_progress", conclusion: null } }, "run-changed");
});
test("bounded run pagination never silently scans for a good result", async () => {
  const run = { ...fixture().run, event: "push" };
  const page = { total_count: 50, workflow_runs: Array.from({ length: 20 }, () => run) };
  const { calls } = await outcome({ pages: [page, page] }, "run-page-bound");
  assert.equal(calls.length, 3);
});
test("a second-page expected run succeeds within seven-call ceiling", async () => {
  const run = fixture().run;
  const { calls } = await outcome({ pages: [
    { total_count: 21, workflow_runs: Array.from({ length: 20 }, () => ({ ...run, event: "push" })) },
    { total_count: 21, workflow_runs: [run] },
  ] }, "fresh-readable", "passed");
  assert.equal(calls.length, 7);
});
test("incomplete artifact pagination fails bounded", async () => { await outcome({ artifactList: { total_count: 101 } }, "artifact-list-bound"); });
for (const call of [1, 2, 3, 4, 5, 6]) test(`denied or unusable read ${call} fails without private error retention`, async () => {
  await outcome({ deny: call }, "guard-unavailable");
});
test("safe recovery has no persistent error/finding failure loop", async () => {
  await outcome({ run: { conclusion: "failure" } }, "producer-unsuccessful");
  await outcome({ status: s => { s.lastRun.status = "blocked"; s.lastRun.openIssues = [{ kind: "actions", summary: "previous failure" }]; } }, "fresh-findings-only", "passed");
  await outcome({}, "fresh-readable", "passed");
});
test("reruns are explicitly unqualified; a fresh first attempt recovers", async () => {
  await outcome({ run: { run_attempt: 2 } }, "producer-attempt-unqualified");
  await outcome({}, "fresh-readable", "passed");
});

test("real CLI happy path exercises fixed metadata reads, binary download, unzip and summary offline", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "quality-cli-success-"));
  try {
    const f = fixture({ now: Date.now() });
    const prefix = `repos/${REPO}/actions`;
    const endpoints = [`${prefix}/workflows/dev-github-quality-loop.yml`,
      `${prefix}/workflows/90/runs?branch=main&per_page=20&page=1`, `${prefix}/runs/501`,
      `${prefix}/runs/501/artifacts?per_page=100`, `${prefix}/artifacts/700/zip`];
    const replies = {};
    for (const endpoint of endpoints) {
      const binary = endpoint.endsWith("/zip");
      const data = await f.api(endpoint, binary);
      replies[endpoint] = binary ? { binary: data.toString("base64") } : { json: data };
    }
    writeFileSync(path.join(directory, "responses.json"), JSON.stringify(replies));
    writeFileSync(path.join(directory, "gh"), `#!${process.execPath}\nconst fs=require('node:fs');const a=process.argv.slice(2);if(a.slice(0,3).join(' ')!=='api --hostname github.com')process.exit(10);fs.appendFileSync(process.env.FIXTURE_CALL,a[3]+'\\n');const d=JSON.parse(fs.readFileSync(process.env.FIXTURE_REPLIES))[a[3]];if(!d)process.exit(11);process.stdout.write(d.binary?Buffer.from(d.binary,'base64'):JSON.stringify(d.json));\n`, { mode: 0o700 });
    const call = path.join(directory, "calls");
    const step = path.join(directory, "summary");
    const result = spawnSync(process.execPath, [new URL("./check-dev-quality-status.mjs", import.meta.url).pathname], {
      env: { PATH: `${directory}${path.delimiter}/usr/bin${path.delimiter}/bin`, GH_TOKEN: "inert-fixture-only", GITHUB_REPOSITORY: REPO,
        FIXTURE_REPLIES: path.join(directory, "responses.json"), FIXTURE_CALL: call, GITHUB_STEP_SUMMARY: step },
      encoding: "utf8", timeout: 10000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).category, "fresh-readable");
    assert.equal(readFileSync(call, "utf8").trim().split("\n").length, 6);
    assert.match(readFileSync(step, "utf8"), /fresh-readable/);
    assert(!result.stdout.includes("inert-fixture-only"));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
test("CLI with missing token fails visibly without falling back to a gh login", () => {
  const result = spawnSync(process.execPath, [new URL("./check-dev-quality-status.mjs", import.meta.url).pathname], {
    env: { PATH: "/nonexistent", GITHUB_REPOSITORY: REPO }, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).category, "credential-missing");
});

for (const run of [{ head_branch: "staging" }, { workflow_id: 999 },
  { repository: { id: 10, full_name: "other/repo" } }, { head_repository: { id: 11, full_name: "fork/repo" } }]) {
  test(`wrong producer identity ${JSON.stringify(run)} fails`, async () => { await outcome({ run }, "run-identity"); });
}
test("malformed list shape, order and artifact metadata fail closed", async () => {
  await outcome({ pages: [{ total_count: 1, workflow_runs: [null] }] }, "run-list-shape");
  const run = fixture().run;
  await outcome({ runs: [run, { ...run, created_at: iso(NOW - 1000) }] }, "run-order");
  await outcome({ runs: [run, { ...run, id: 502, conclusion: "failure" }] }, "run-order");
  await outcome({ artifact: { digest: null } }, "artifact-metadata");
  await outcome({ artifact: { created_at: iso(NOW - 200000) } }, "artifact-window");
});

test("real CLI uses bounded gh adapter, emits sanitized summary on API failure, and never logs raw stderr", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "quality-cli-fixture-"));
  try {
    writeFileSync(path.join(directory, "gh"), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.env.FIXTURE_CALL,JSON.stringify(process.argv.slice(2)));console.error('private-credential-and-response');process.exit(1);\n`, { mode: 0o700 });
    const step = path.join(directory, "summary.md");
    const call = path.join(directory, "call.json");
    const r = spawnSync(process.execPath, [new URL("./check-dev-quality-status.mjs", import.meta.url).pathname], {
      env: { PATH: directory, GITHUB_REPOSITORY: REPO, GH_TOKEN: "inert-fixture-only", GITHUB_STEP_SUMMARY: step, FIXTURE_CALL: call }, encoding: "utf8", timeout: 5000 });
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stdout).category, "metadata-read");
    assert.deepEqual(JSON.parse(readFileSync(call)), ["api", "--hostname", "github.com", `repos/${REPO}/actions/workflows/dev-github-quality-loop.yml`]);
    assert(existsSync(step));
    assert(!`${r.stdout}${r.stderr}${readFileSync(step)}`.includes("private-"));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("workflow keeps the consumer independent and built-in-token-only without schedule/digest drift", () => {
  const workflow = readFileSync(new URL("../.github/workflows/security-quality.yml", import.meta.url), "utf8");
  const block = workflow.split("  dev-quality-status-freshness:\n")[1].split("  alert-digest:\n")[0];
  assert.match(block, /permissions:\n      contents: read\n      actions: read/);
  assert.match(block, /GH_TOKEN: \$\{\{ github.token \}\}/);
  assert.match(block, /timeout-minutes: 5/);
  assert.doesNotMatch(block, /needs:|continue-on-error|secrets\.|schedule:|workflow_dispatch:|dispatches/);
  assert.doesNotMatch(block, /node --test/);
  assert.match(block, /run: node scripts\/check-dev-quality-status.mjs/);
  assert.match(workflow, /cron: "40 16 \* \* \*"/);
});

test("second-precision artifact timestamps allow same-bucket report milliseconds only", async () => {
  await outcome({ status: s => { s.updatedAt = s.lastRun.finishedAt = iso(NOW - 20000 + 999); } }, "fresh-readable", "passed");
  await outcome({ status: s => { s.updatedAt = s.lastRun.finishedAt = iso(NOW - 20000 + 1000); } }, "status-window");
});
test("documented exact main-suffixed run path is accepted; other refs/files are not", async () => {
  await outcome({ run: { path: `${WORKFLOW}@main` } }, "fresh-readable", "passed");
  await outcome({ run: { path: `${WORKFLOW}@staging` } }, "run-identity");
  await outcome({ run: { path: ".github/workflows/other.yml@main" } }, "run-identity");
});
