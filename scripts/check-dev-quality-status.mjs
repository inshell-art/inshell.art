#!/usr/bin/env node
// Read-only exact-run consumer. No PAT, dispatch, retry, previous-success fallback
// or quality clearance. A findings-only report can be complete and fresh.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const REPO = "inshell-art/inshell.art";
const WORKFLOW = ".github/workflows/dev-github-quality-loop.yml";
const NAME = "dev-github-quality-status";
const REQUIRED = ["github_branch_head", "actions", "dependabot", "code_scanning", "secret_scanning"];
export const MAX_AGE_SECONDS = 36 * 60 * 60;
const MAX_ARCHIVE = 1024 * 1024;
const MAX_METADATA = 1024 * 1024;
const MAX_STATUS = 128 * 1024;
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const id = value => Number.isSafeInteger(value) && value > 0;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const objects = value => Array.isArray(value) && value.every(record);
const runPath = value => value === WORKFLOW || value === `${WORKFLOW}@main`;
const fail = category => { throw Object.assign(new Error(category), { category }); };
function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) fail("invalid-time");
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 19) !== value.slice(0, 19)) fail("invalid-time");
  return time;
}

// gh receives fixed github.com paths only. Never retain stdout/stderr/headers on
// failure. Seven invocations maximum (two run-list pages); no --paginate or retry.
export async function githubRead(endpoint, binary = false) {
  try {
    const { stdout } = await exec("gh", ["api", "--hostname", "github.com", endpoint], {
      encoding: binary ? "buffer" : "utf8", timeout: 20000,
      maxBuffer: binary ? MAX_ARCHIVE : MAX_METADATA,
    });
    return binary ? stdout : JSON.parse(stdout);
  } catch { fail(binary ? "artifact-download" : "metadata-read"); }
}

export async function readArchive(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_ARCHIVE) fail("artifact-archive");
  const directory = await mkdtemp(path.join(tmpdir(), "inshell-quality-guard-"));
  try {
    const zip = path.join(directory, "report.zip");
    await writeFile(zip, bytes, { mode: 0o600 });
    const options = { encoding: "utf8", timeout: 10000, maxBuffer: MAX_STATUS };
    const { stdout: listing } = await exec("unzip", ["-Z1", zip], options);
    const names = listing.trimEnd().split("\n");
    // Stream one exact member to memory; never extract archive paths to disk.
    if (names.filter(name => name === "status.json").length !== 1 ||
        names.length > 100 || names.some(name => !/^(?:status\.json|runs\/[A-Za-z0-9_.-]+\.md|runs\/)$/.test(name))) fail("artifact-members");
    const { stdout } = await exec("unzip", ["-p", zip, "status.json"], options);
    return JSON.parse(stdout);
  } catch (error) {
    fail(error.category || "artifact-archive");
  } finally {
    // This invocation's own mkdtemp only; no workspace or producer files.
    await rm(directory, { recursive: true, force: true });
  }
}

export async function checkQualityStatus({ now = Date.now(), api = githubRead, unpack = readArchive, repo = REPO } = {}) {
  const summary = { version: 1, guard: "dev-quality-status-freshness", repo: REPO, branch: "main", outcome: "failed",
    category: null, checkedAt: new Date(now).toISOString(), maxAgeSeconds: MAX_AGE_SECONDS,
    runUrl: null, producerSourceSha: null, producerAttempt: null, inspectedBranchHeadSha: null,
    artifactId: null, artifactDigest: null, reportUpdatedAt: null, ageSeconds: null,
    reportStatus: null, findingCount: null, readErrorCount: null,
    meaning: "Evidence freshness/read-completeness only; not repo-quality or release clearance." };
  try {
    if (repo !== REPO) fail("repository-identity");
    const prefix = `repos/${REPO}/actions`;
    const workflow = await api(`${prefix}/workflows/dev-github-quality-loop.yml`);
    if (!record(workflow) || !id(workflow.id) || workflow.path !== WORKFLOW) fail("workflow-identity");
    if (workflow.state !== "active") fail("producer-disabled");
    let selected;
    let lastCreated = Infinity;
    let lastId = Infinity;
    for (let page = 1; page <= 2; page++) {
      const data = await api(`${prefix}/workflows/${workflow.id}/runs?branch=main&per_page=20&page=${page}`);
      if (!record(data) || !Number.isSafeInteger(data.total_count) || data.total_count < 0 ||
          !objects(data.workflow_runs) || data.workflow_runs.length > 20 || data.total_count < data.workflow_runs.length) fail("run-list-shape");
      for (const run of data.workflow_runs) {
        const created = timestamp(run.created_at);
        if (!id(run.id) || created > lastCreated || created > now || (created === lastCreated && run.id > lastId)) fail("run-order");
        lastCreated = created;
        lastId = run.id;
        if (!selected && ["schedule", "workflow_dispatch"].includes(run.event)) selected = run;
      }
      if (selected) break;
      if (page * 20 >= data.total_count) fail("producer-missing");
      if (page === 2) fail("run-page-bound");
    }
    const validateRun = run => {
      if (!record(run) || !id(run.id) || run.workflow_id !== workflow.id ||
          !runPath(run.path) || run.head_branch !== "main" || !sha(run.head_sha) ||
          run.repository?.full_name !== REPO || !id(run.repository?.id) ||
          run.head_repository?.full_name !== REPO || run.head_repository?.id !== run.repository.id ||
          !["schedule", "workflow_dispatch"].includes(run.event) || !id(run.run_attempt) ||
          run.html_url !== `https://github.com/${REPO}/actions/runs/${run.id}`) fail("run-identity");
      const created = timestamp(run.created_at);
      if (created > now) fail("invalid-time");
      return run;
    };
    validateRun(selected);
    summary.runUrl = selected.html_url;
    summary.producerSourceSha = selected.head_sha;
    summary.producerAttempt = selected.run_attempt;
    const run = validateRun(await api(`${prefix}/runs/${selected.id}`));
    if (run.id !== selected.id || run.run_attempt !== selected.run_attempt || run.head_sha !== selected.head_sha) fail("run-changed");
    // Current producer payload/artifact metadata cannot bind an attempt. Do not
    // accept old-attempt bytes on a rerun, even if its final conclusion succeeds.
    if (run.run_attempt !== 1) fail("producer-attempt-unqualified");
    // No sleep/recheck and no older report. Pending is visible and exits nonzero.
    if (["queued", "in_progress", "waiting", "requested", "pending"].includes(run.status)) {
      summary.outcome = "pending";
      fail("producer-pending");
    }
    if (run.status !== "completed" || run.conclusion !== "success") fail("producer-unsuccessful");
    const start = timestamp(run.run_started_at);
    const end = timestamp(run.updated_at);
    if (start < timestamp(run.created_at) || end < start || end > now) fail("run-window");
    const listed = await api(`${prefix}/runs/${run.id}/artifacts?per_page=100`);
    if (!record(listed) || !Number.isSafeInteger(listed.total_count) || listed.total_count < 0 ||
        !objects(listed.artifacts) || listed.total_count !== listed.artifacts.length || listed.total_count > 100) fail("artifact-list-bound");
    const matching = listed.artifacts.filter(artifact => artifact.name === NAME);
    if (matching.length !== 1) fail(matching.length ? "artifact-duplicate" : "artifact-missing");
    const artifact = matching[0];
    if (!id(artifact.id) || artifact.workflow_run?.id !== run.id ||
        artifact.workflow_run?.head_branch !== "main" || artifact.workflow_run?.head_sha !== run.head_sha ||
        artifact.workflow_run?.repository_id !== run.repository.id) fail("artifact-identity");
    summary.artifactId = artifact.id;
    if (artifact.expired !== false || timestamp(artifact.expires_at) <= now) fail("artifact-expired");
    const created = timestamp(artifact.created_at);
    const updated = timestamp(artifact.updated_at);
    if (created < start || updated < created || updated > end || updated > now) fail("artifact-window");
    if (!Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes <= 0 ||
        artifact.size_in_bytes > MAX_ARCHIVE || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)) fail("artifact-metadata");
    summary.artifactDigest = artifact.digest;
    const bytes = await api(`${prefix}/artifacts/${artifact.id}/zip`, true);
    if (!Buffer.isBuffer(bytes) || bytes.length > MAX_ARCHIVE || bytes.length !== artifact.size_in_bytes ||
        `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== artifact.digest) fail("artifact-digest");
    const status = await unpack(bytes);
    const last = status?.lastRun;
    if (!record(status) || status.version !== 1 || status.contract !== "dev-github-quality-loop-contract" ||
        status.contractVersion !== 1 || status.repo !== REPO || status.mode !== "observe-and-repair" ||
        !record(last) || last.branch !== "main" || !sha(last.branchHeadSha) || last.workflowRunUrl !== run.html_url) fail("status-identity");
    summary.inspectedBranchHeadSha = last.branchHeadSha;
    if (!objects(last.openIssues) || !objects(last.readErrors)) fail("status-shape");
    summary.findingCount = last.openIssues.length;
    summary.readErrorCount = last.readErrors.length;
    if (!Array.isArray(last.checked) || last.checked.length !== REQUIRED.length ||
        new Set(last.checked).size !== REQUIRED.length || !REQUIRED.every(name => last.checked.includes(name))) fail("required-reads");
    if (last.readErrors.length) fail("report-read-errors");
    if (last.status !== (last.openIssues.length ? "blocked" : "ok")) fail("report-semantics");
    summary.reportStatus = last.status;
    const began = timestamp(last.startedAt);
    const finished = timestamp(last.finishedAt);
    const updatedAt = timestamp(status.updatedAt);
    // GitHub metadata has second precision; reports retain real milliseconds.
    // Permit the same second bucket, never a later second or any future time.
    if (began < start || finished < began || Math.floor(finished / 1000) > Math.floor(created / 1000) ||
        updatedAt !== finished || Math.floor(finished / 1000) > Math.floor(end / 1000) || finished > now) fail("status-window");
    summary.reportUpdatedAt = status.updatedAt;
    summary.ageSeconds = (now - finished) / 1000;
    if (summary.ageSeconds > MAX_AGE_SECONDS) fail("report-stale");
    // Close a rerun/attempt race without trusting a previously fetched artifact.
    const final = validateRun(await api(`${prefix}/runs/${run.id}`));
    if (final.id !== run.id || final.run_attempt !== run.run_attempt || final.head_sha !== run.head_sha ||
        final.status !== "completed" || final.conclusion !== "success" || final.updated_at !== run.updated_at) fail("run-changed");
    summary.outcome = "passed";
    summary.category = last.openIssues.length ? "fresh-findings-only" : "fresh-readable";
  } catch (error) {
    // Categories are authored constants, never arbitrary API bodies/errors.
    summary.category = error.category || "guard-unavailable";
  }
  return summary;
}

export async function main(env = process.env) {
  // Do not silently use an interactive gh login when the job token is missing.
  const api = env.GH_TOKEN ? githubRead : async () => fail("credential-missing");
  const summary = await checkQualityStatus({ repo: env.GITHUB_REPOSITORY || REPO, api });
  const json = JSON.stringify(summary, null, 2);
  console.log(json);
  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(env.GITHUB_STEP_SUMMARY, `## DEV quality report freshness\n\n\`\`\`json\n${json}\n\`\`\`\n`);
  }
  return summary.outcome === "passed" ? 0 : 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }).catch(() => {
    console.error("DEV quality guard summary could not be written.");
    process.exitCode = 1;
  });
}
