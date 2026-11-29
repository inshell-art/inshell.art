import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import {
  latestWorkflowRuns,
  selectCurrentHeadWorkflowRuns,
} from "./dev-github-quality-loop.mjs";

test("ignores completed workflow runs from obsolete branch heads", () => {
  const currentHeadSha = "ce29c6e";
  const staleHeadSha = "48d87ee";
  const workflowRuns = [
    {
      id: 27495688502,
      workflow_id: 11,
      name: "Dependabot Updates",
      conclusion: "failure",
      head_sha: staleHeadSha,
    },
    {
      id: 27542398536,
      workflow_id: 11,
      name: "Dependabot Updates",
      conclusion: "success",
      head_sha: currentHeadSha,
    },
    {
      id: 27542398537,
      workflow_id: 12,
      name: "test",
      conclusion: "success",
      head_sha: currentHeadSha,
    },
  ];

  const { currentHeadRuns, ignoredStaleRuns } = selectCurrentHeadWorkflowRuns({
    workflowRuns,
    branchHeadSha: currentHeadSha,
  });
  const latestRuns = latestWorkflowRuns(currentHeadRuns);

  assert.equal(ignoredStaleRuns.length, 1);
  assert.deepEqual(latestRuns.map((run) => run.id), [27542398536, 27542398537]);
  assert.equal(latestRuns.some((run) => run.conclusion === "failure"), false);
});

test("keeps all completed workflow runs when branch head is unavailable", () => {
  const workflowRuns = [
    { id: 1, workflow_id: 11, conclusion: "failure", head_sha: "old" },
    { id: 2, workflow_id: 12, conclusion: "success", head_sha: "current" },
  ];

  const { currentHeadRuns, ignoredStaleRuns } = selectCurrentHeadWorkflowRuns({
    workflowRuns,
    branchHeadSha: null,
  });

  assert.deepEqual(currentHeadRuns, workflowRuns);
  assert.deepEqual(ignoredStaleRuns, []);
});

// Exercise the real CLI using a local gh stub, with no inherited credentials
// or real GitHub/network capability. Every required API call is recorded.
const surfaces = ["github_branch_head", "github_actions", "dependabot", "code_scanning", "secret_scanning"];
function runFixture({ fail, malformed, invalidEntry, findings = false, workflowRuns = [] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "inshell-quality-test-"));
  try {
    writeFileSync(path.join(dir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const endpoint = process.argv[3];
const kind = endpoint.includes("/branches/") ? "github_branch_head" :
  endpoint.includes("/actions/runs") ? "github_actions" :
  endpoint.includes("/dependabot/") ? "dependabot" :
  endpoint.includes("/code-scanning/") ? "code_scanning" : "secret_scanning";
fs.appendFileSync(process.env.QUALITY_CALLS, kind + "\\n");
const fixture = JSON.parse(process.env.QUALITY_FIXTURE);
if (fixture.fail === kind) {
  console.error("Resource not accessible by personal access token (HTTP 403)");
  process.exit(1);
}
if (fixture.malformed === kind) { console.log("{}"); process.exit(0); }
if (fixture.malformed === "invalid-json") { console.log("not-json-private-body"); process.exit(0); }
if (fixture.invalidEntry === kind) { console.log(JSON.stringify(kind === "github_actions" ? { workflow_runs: [null] } : [null])); process.exit(0); }
const sha = "a".repeat(40);
const data = kind === "github_branch_head" ? { commit: { sha } } :
  kind === "github_actions" ? { workflow_runs: fixture.workflowRuns } :
  fixture.findings && kind === "dependabot" ? [{ number: 1, security_advisory: { severity: "high", summary: "Fixture finding" }, dependency: { package: { name: "fixture" } } }] : [];
console.log(JSON.stringify(data));
`, { mode: 0o700 });
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./dev-github-quality-loop.mjs", import.meta.url)),
      "--repo", "fixture/quality", "--output", path.join(dir, "status.json"), "--runs-dir", path.join(dir, "runs")], {
      encoding: "utf8", timeout: 15000,
      env: { PATH: dir, QUALITY_FIXTURE: JSON.stringify({ fail, malformed, invalidEntry, findings, workflowRuns }), QUALITY_CALLS: path.join(dir, "calls"),
        GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "fixture/quality", GITHUB_RUN_ID: "123" },
    });
    assert.equal(result.error, undefined);
    const status = JSON.parse(readFileSync(path.join(dir, "status.json"), "utf8"));
    const notes = readdirSync(path.join(dir, "runs"));
    assert.equal(notes.length, 1);
    const note = readFileSync(path.join(dir, "runs", notes[0]), "utf8");
    assert.deepEqual(readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").sort(), [...surfaces].sort());
    assert.deepEqual(status.lastRun.checked, ["github_branch_head", "actions", "dependabot", "code_scanning", "secret_scanning"]);
    return { result, status, note };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("readable empty surfaces exit zero with healthy status and published-output files", () => {
  const { result, status, note } = runFixture();
  assert.equal(result.status, 0);
  assert.equal(status.lastRun.status, "ok");
  assert.deepEqual(status.lastRun.readErrors, []);
  assert.deepEqual(status.lastRun.openIssues, []);
  assert.match(note, /Status: ok/);
});

test("open findings remain distinct from read/authentication failure", () => {
  const { result, status } = runFixture({ findings: true });
  assert.equal(result.status, 0);
  assert.equal(status.lastRun.status, "blocked");
  assert.deepEqual(status.lastRun.readErrors, []);
  assert.equal(status.lastRun.openIssues.length, 1);
  assert.equal(status.ops.activeAlerts[0].key, "dev.github_quality.blocked");
});

test("reader recovery after this workflow's prior failure does not perpetuate its own failed check", () => {
  const denied = runFixture({ fail: "secret_scanning" });
  assert.equal(denied.result.status, 1);

  const previousSelf = { id: 120, workflow_id: 7, name: "dev-github-quality-loop",
    path: ".github/workflows/dev-github-quality-loop.yml", head_sha: "a".repeat(40), conclusion: "failure" };
  // The repaired reader still reports the previous failed run honestly, but an
  // Actions finding is not a new reader error and must not fail this run again.
  const recovered = runFixture({ workflowRuns: [previousSelf] });
  assert.equal(recovered.result.status, 0);
  assert.deepEqual(recovered.status.lastRun.readErrors, []);
  assert.equal(recovered.status.lastRun.status, "blocked");
  assert.deepEqual(recovered.status.lastRun.openIssues.map(issue => issue.details.runId), [120]);

  const successfulSelf = { ...previousSelf, id: 121, conclusion: "success" };
  const following = runFixture({ workflowRuns: [successfulSelf, previousSelf] });
  assert.equal(following.result.status, 0);
  assert.equal(following.status.lastRun.status, "ok");
  assert.deepEqual(following.status.lastRun.openIssues, []);

  const unrelated = { id: 122, workflow_id: 8, name: "test", head_sha: "a".repeat(40), conclusion: "failure" };
  const stillBlocked = runFixture({ workflowRuns: [unrelated, successfulSelf, previousSelf], findings: true });
  assert.equal(stillBlocked.result.status, 0);
  assert.deepEqual(stillBlocked.status.lastRun.readErrors, []);
  assert.equal(stillBlocked.status.lastRun.status, "blocked");
  assert.deepEqual(stillBlocked.status.lastRun.openIssues.map(issue => issue.kind), ["github_actions", "dependabot"]);
});

for (const surface of surfaces) {
  test(`${surface} read failure exits nonzero after preserving status and run note`, () => {
    const { result, status, note } = runFixture({ fail: surface });
    assert.equal(result.status, 1);
    assert.equal(status.lastRun.status, "blocked");
    assert.deepEqual(status.lastRun.readErrors.map(error => error.kind), [surface]);
    assert.match(note, /HTTP 403/);
    assert.equal(status.ops.activeAlerts[0].key, "dev.github_quality.blocked");
  });
  test(`${surface} malformed successful response is not treated as an empty healthy surface`, () => {
    const { result, status } = runFixture({ malformed: surface });
    assert.equal(result.status, 1);
    assert.deepEqual(status.lastRun.readErrors.map(error => error.kind), [surface]);
    assert.match(status.lastRun.readErrors[0].error.message, /required shape/);
  });
  if (surface !== "github_branch_head") {
    test(`${surface} invalid list entry still produces a blocked status artifact`, () => {
      const { result, status } = runFixture({ invalidEntry: surface });
      assert.equal(result.status, 1);
      assert.deepEqual(status.lastRun.readErrors.map(error => error.kind), [surface]);
    });
  }
}

test("an open finding cannot hide a simultaneous reader failure", () => {
  const { result, status } = runFixture({ findings: true, fail: "secret_scanning" });
  assert.equal(result.status, 1);
  assert.equal(status.lastRun.openIssues.length, 1);
  assert.deepEqual(status.lastRun.readErrors.map(error => error.kind), ["secret_scanning"]);
});

test("invalid JSON fails closed without retaining raw security response excerpts", () => {
  const { result, status, note } = runFixture({ malformed: "invalid-json" });
  assert.equal(result.status, 1);
  assert.equal(status.lastRun.readErrors.length, 5);
  assert.doesNotMatch(JSON.stringify(status) + note + result.stdout + result.stderr, /not-json-private-body/);
});

test("quality workflow always attempts status upload without suppressing the read failure", () => {
  const source = readFileSync(new URL("../.github/workflows/dev-github-quality-loop.yml", import.meta.url), "utf8");
  assert.match(source, /name: Publish DEV quality status\s+if: \$\{\{ always\(\) \}\}\s+uses: actions\/upload-artifact@/);
  assert.match(source, /if-no-files-found: error/);
  assert.doesNotMatch(source, /continue-on-error|\|\| true/);
});
