import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { checkReleaseEvidence, EVIDENCE_PATH, HOME_OFF_CODEX_ONLY as binding,
  HOME_OFF_CONTROL_FILES, releaseEvidenceContext, releaseEvidenceSummary, validateReleaseEvidence } from "./check-release-evidence.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const previewTime = Date.parse(binding.previewVerifiedAt);
const fixtureTime = offsetMs => new Date(previewTime + offsetMs).toISOString();
const now = previewTime + 3_600_000; // Inert fixture clock, never live evidence.
const fixtureClock = "data:text/javascript,Date.now=()=>Number(process.env.RELEASE_TEST_NOW_MS)";
const hash = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const digest = digit => `sha256:${digit.repeat(64)}`;
const ci = { kind: "shipping-ci", workflow: "test", event: "pull_request", ref: "refs/pull/999/merge", baseRef: "main", job: "build" };
const deployment = { kind: "deployment", workflow: "deploy-pages", event: "workflow_dispatch", ref: "refs/heads/main",
  job: "deploy-home", target: "all", branch: "main", homeMeasurement: "off" };
function fixtureEvidence() {
  return { schema: "inshell.thought.release-evidence.v2", candidateCommit: binding.candidateCommit,
    reviewedBy: "Inert offline reviewer", reviewedAt: fixtureTime(1_800_000),
    homeOffCodexOnly: { ...binding,
      controlFiles: Object.fromEntries(HOME_OFF_CONTROL_FILES.map(file => [file, hash(readFileSync(join(root, file)))])),
      originalHttp: { rawResponseSha256: digest("1"), originalToolOutputSha256: digest("2"),
        canonicalAcknowledgementSha256: digest("3"), httpStatus: 200, curlExit: 0, originalBytesReviewed: true } },
    cells: [{ machine: "mac-b", agent: "codex", testedCommit: binding.candidateCommit, mode: "real-canary",
      execution: "desktop-deep-link", surface: "codex", state: "returned", runId: "plain_inert-offline-qualification",
      osVersion: "macOS 26.7", appVersion: "Codex 26.1207", browserVersion: "Chrome 143",
      metadataSource: "unknown", launchObserved: true, previewObserved: true, completedAt: fixtureTime(1_200_000),
      origin: "https://preview.inshell.art", transport: "plain-http", returnObserved: true, reviewObserved: true,
      saveObserved: true, reloadObserved: true, loadObserved: true, conflict: false, integrityChecked: true,
      acknowledgementSha256: digest("3"), briefSha256: digest("4"), recordSha256: digest("5"),
      savedRecordSha256: digest("5"), loadedRecordSha256: digest("5"), promptLineSha256: digest("6"),
      agentLineSha256: digest("7"), acceptedAt: fixtureTime(600_000) }] };
}
const validate = (value, context = ci) => validateReleaseEvidence(value, now, context);
test("inert exact one-cell record qualifies only the named exception, with distinct original/canonical claims", () => {
  const value = fixtureEvidence();
  assert.deepEqual(validate(value), []);
  assert.deepEqual(validate(value, deployment), []);
  assert.deepEqual(validate(value, { ...deployment, job: "deploy-thought" }), []);
  assert.notEqual(value.homeOffCodexOnly.originalHttp.rawResponseSha256, value.cells[0].acknowledgementSha256);
  // Compact server JSON can equal the independently canonicalized acknowledgement.
  value.homeOffCodexOnly.originalHttp.rawResponseSha256 = value.cells[0].acknowledgementSha256;
  assert.deepEqual(validate(value), []);
  assert.match(releaseEvidenceSummary(value), /1\/1 Mac B Codex/);
  assert.match(releaseEvidenceSummary(value), /Claude Code.*NOT qualified/);
  assert.doesNotMatch(releaseEvidenceSummary(value), /2\/2/);
});
for (const [name, mutate] of [
  ["absent exception", e => { delete e.homeOffCodexOnly; }],
  ["wrong candidate", e => { e.candidateCommit = "a".repeat(40); }],
  ["wrong tested source", e => { e.cells[0].testedCommit = "a".repeat(40); }],
  ["wrong tested tree", e => { e.homeOffCodexOnly.candidateTree = "a".repeat(40); }],
  ["wrong Home Preview", e => { e.homeOffCodexOnly.homePreview = "prior-preview"; }],
  ["wrong THOUGHT Preview", e => { e.homeOffCodexOnly.thoughtPreview = "prior-preview"; }],
  ["wrong Preview run", e => { e.homeOffCodexOnly.previewRunId--; }],
  ["stale Preview binding", e => { e.homeOffCodexOnly.previewVerifiedAt = fixtureTime(-86_400_000); }],
  ["stale canary before Preview", e => { e.cells[0].acceptedAt = fixtureTime(-86_400_000); }],
  ["canary before final served witness", e => { e.cells[0].acceptedAt = fixtureTime(-1); }],
  ["canary in witness millisecond", e => { e.cells[0].acceptedAt = fixtureTime(0); }],
  ["wrong scope review", e => { e.homeOffCodexOnly.scopeReviewSha256 = digest("0"); }],
  ["Claude coverage invented", e => { e.homeOffCodexOnly.claudeCoverage = "qualified"; }],
  ["missing original HTTP", e => { delete e.homeOffCodexOnly.originalHttp; }],
  ["missing raw response digest", e => { delete e.homeOffCodexOnly.originalHttp.rawResponseSha256; }],
  ["malformed raw response digest", e => { e.homeOffCodexOnly.originalHttp.rawResponseSha256 = "Verified"; }],
  ["missing original output digest", e => { delete e.homeOffCodexOnly.originalHttp.originalToolOutputSha256; }],
  ["original response not reviewed", e => { e.homeOffCodexOnly.originalHttp.originalBytesReviewed = false; }],
  ["wrong HTTP status", e => { e.homeOffCodexOnly.originalHttp.httpStatus = 500; }],
  ["failed curl", e => { e.homeOffCodexOnly.originalHttp.curlExit = 7; }],
  ["canonical acknowledgement mismatch", e => { e.homeOffCodexOnly.originalHttp.canonicalAcknowledgementSha256 = digest("0"); }],
  ["missing cell acknowledgement", e => { delete e.cells[0].acknowledgementSha256; }],
  ["saved record mismatch", e => { e.cells[0].savedRecordSha256 = digest("0"); }],
  ["loaded record mismatch", e => { e.cells[0].loadedRecordSha256 = digest("0"); }],
  ["return not inspected", e => { e.cells[0].returnObserved = false; }],
  ["missing human review", e => { e.cells[0].reviewObserved = false; }],
  ["wrong origin", e => { e.cells[0].origin = "https://inshell.art"; }],
  ["wrong machine", e => { e.cells[0].machine = "mac-a"; }],
  ["Claude instead of Codex", e => { e.cells[0].agent = "claude"; }],
  ["second cell", e => { e.cells.push({ ...e.cells[0], runId: "plain_other-offline-cell" }); }],
  ["legacy transport/schema", e => { e.schema = "inshell.thought.release-evidence.v1"; }],
  ["mixed carry-forward", e => { e.carryForward = {}; }],
  ["mixed composite", e => { e.composite = {}; }],
  ["missing control hash", e => { delete e.homeOffCodexOnly.controlFiles[HOME_OFF_CONTROL_FILES[0]]; }],
  ["malformed control hash", e => { e.homeOffCodexOnly.controlFiles[HOME_OFF_CONTROL_FILES[0]] = "unknown"; }],
  ["extra control path", e => { e.homeOffCodexOnly.controlFiles["apps/home/src/App.tsx"] = digest("0"); }],
  ["raw capability field", e => { e.homeOffCodexOnly.originalHttp.url = "inert-not-a-url"; }],
  ["unreviewed record", e => { e.reviewedBy = ""; }],
]) test(`one-release record rejects ${name}`, () => { const e = fixtureEvidence(); mutate(e); assert(validate(e).length); });

for (const [name, context] of [
  ["missing context", {}], ["null context", null], ["partial deployment", {kind:"deployment"}],
  ["Home target", {...deployment,target:"home"}], ["THOUGHT target", {...deployment,target:"thought"}],
  ["measurement ON", {...deployment,homeMeasurement:"qualified-home-v1"}], ["missing measurement mode", {...deployment,homeMeasurement:undefined}],
  ["staging branch", {...deployment,branch:"staging"}], ["wrong checked-out ref", {...deployment,ref:"refs/heads/staging"}],
  ["wrong deploy workflow", {...deployment,workflow:"other"}], ["wrong deploy job", {...deployment,job:"other"}],
  ["push instead of dispatch", {...deployment,event:"push"}],
  ["PR targets staging", {...ci,baseRef:"staging"}], ["CI staging push", {...ci,event:"push",ref:"refs/heads/staging"}],
  ["CI wrong workflow", {...ci,workflow:"other"}], ["CI other job", {...ci,job:"fast-feedback"}],
]) test(`one-release context rejects ${name}`, () => assert(validate(fixtureEvidence(),context).length));
test("ordinary two-client requirement is unchanged without the named record", () => {
  const value = fixtureEvidence(); delete value.homeOffCodexOnly;
  assert.match(validate(value).join(), /Missing cell: plain-http\/mac-b\/claude/);
  value.cells.push({...value.cells[0],agent:"claude",surface:"code",runId:"plain_inert-claude-control",acknowledgementSha256:digest("8")});
  assert.deepEqual(validate(value,{}),[]);
  assert.match(releaseEvidenceSummary(value),/2\/2/);
});

const ciWorkflow = load(readFileSync(join(root,".github/workflows/test.yml"),"utf8"));
const deployWorkflow = load(readFileSync(join(root,".github/workflows/deploy-pages.yml"),"utf8"));
test("both actual Production jobs pass actual inputs; strict conditions/commands/defaults are preserved", () => {
  assert.equal(deployWorkflow.on.workflow_dispatch.inputs.home_measurement.default,"off");
  for(const job of ["deploy-home","deploy-thought"]) {
    const steps=deployWorkflow.jobs[job].steps;
    const step=steps.find(s=>s.name==="Require reviewed real-agent evidence before production publishing");
    assert.equal(step.if,"${{ github.event.inputs.branch == 'main' }}");
    assert.equal(step.run,"pnpm run check:release-evidence");
    assert.deepEqual(step.env,{RELEASE_EVIDENCE_CONTEXT:"deployment",RELEASE_EVIDENCE_TARGET:"${{ github.event.inputs.target }}",
      RELEASE_EVIDENCE_BRANCH:"${{ github.event.inputs.branch }}",RELEASE_EVIDENCE_HOME_MEASUREMENT:"${{ github.event.inputs.home_measurement }}"});
    assert.equal(deployWorkflow.jobs[job].steps.find(s=>s.uses?.startsWith("actions/checkout@")).with.ref,"${{ github.event.inputs.branch }}");
  }
  const steps=ciWorkflow.jobs.build.steps;
  assert.match(readFileSync(join(root,"scripts/release-readiness.test.mjs"),"utf8"),/import "\.\/home-off-codex-only\.test\.mjs";/);
  for(const name of ["Classify production qualification scope for CI","Require reviewed real-agent evidence for shipping CI"]) {
    assert.equal(steps.find(s=>s.name===name).env.RELEASE_EVIDENCE_CONTEXT,"shipping-ci");
  }
  const strict=steps.find(s=>s.name==="Require reviewed real-agent evidence for shipping CI");
  assert.match(strict.if,/outputs.scope != 'repo-only'/);
  assert.equal(strict.run,"pnpm run check:release-evidence");
  assert.equal(strict["continue-on-error"],undefined);
  assert(!JSON.stringify(deployWorkflow).includes("homeOffCodexOnly"),"no dispatch override");
});
test("workflow context reader preserves missing values; no favorable defaults", () => {
  assert(validate(fixtureEvidence(),releaseEvidenceContext({})).length);
  const context=releaseEvidenceContext({RELEASE_EVIDENCE_CONTEXT:"deployment",GITHUB_WORKFLOW:"deploy-pages",GITHUB_EVENT_NAME:"workflow_dispatch",
    GITHUB_REF:"refs/heads/main",GITHUB_JOB:"deploy-thought",RELEASE_EVIDENCE_TARGET:"all",RELEASE_EVIDENCE_BRANCH:"main",RELEASE_EVIDENCE_HOME_MEASUREMENT:"off"});
  assert.deepEqual(validate(fixtureEvidence(),context),[]);
});

test("actual source/history checker and exact shipping CI inline reject source, hash, mode and context drift", async t => {
  t.mock.method(Date,"now",()=>now);
  const dir=mkdtempSync(join(tmpdir(),"inshell-home-off-gate-"));
  const checkout=join(dir,"source");
  const actualEvidenceBefore=readFileSync(join(root,EVIDENCE_PATH));
  const git=(...args)=>execFileSync("git",args,{cwd:checkout,encoding:"utf8",stdio:["ignore","pipe","pipe"]});
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  execFileSync("git",["clone","--quiet","--shared","--no-checkout",root,checkout],{stdio:"pipe"});
  git("checkout","--quiet","--detach",binding.candidateCommit);
  const writeEvidence=e=>writeFileSync(join(checkout,EVIDENCE_PATH),JSON.stringify(e));
  function reset() {
    for(const file of HOME_OFF_CONTROL_FILES) {
      mkdirSync(dirname(join(checkout,file)),{recursive:true});
      copyFileSync(join(root,file),join(checkout,file)); chmodSync(join(checkout,file),0o644);
    }
    writeEvidence(fixtureEvidence());
  }
  const scopeStep=ciWorkflow.jobs.build.steps.find(s=>s.id==="production_scope");
  const inline=scopeStep.run.match(/node --input-type=module <<'NODE'\n([\s\S]*?)\nNODE/)[1];
  const inlineResult=(extra={})=>{
    const output=join(dir,"output");if(existsSync(output))rmSync(output);
    const result=spawnSync(process.execPath,["--import",fixtureClock,"--input-type=module","-"],{
      cwd:checkout,encoding:"utf8",input:inline,
      env:{PATH:process.env.PATH,HOME:process.env.HOME,RELEASE_TEST_NOW_MS:String(now),
        GITHUB_OUTPUT:output,PRODUCTION_CI_BASE_REF:binding.candidateCommit,
        RELEASE_EVIDENCE_CONTEXT:"shipping-ci",GITHUB_WORKFLOW:"test",GITHUB_JOB:"build",GITHUB_EVENT_NAME:"pull_request",
        GITHUB_BASE_REF:"main",GITHUB_REF:"refs/pull/999/merge",...extra}});
    return {...result,output:existsSync(output)?readFileSync(output,"utf8"):""};
  };
  reset();assert.deepEqual(checkReleaseEvidence(checkout,ci),[]);
  for (const job of ["deploy-home", "deploy-thought"]) await t.test(`actual ${job} CLI consumes the existing workflow inputs and reports Codex-only`,()=>{
    reset();
    const step=deployWorkflow.jobs[job].steps.find(s=>s.name==="Require reviewed real-agent evidence before production publishing");
    const workflowInputs = new Map([
      ["${{ github.event.inputs.target }}", "target"],
      ["${{ github.event.inputs.branch }}", "branch"],
      ["${{ github.event.inputs.home_measurement }}", "home_measurement"],
    ]);
    const inputEnv = inputs => Object.fromEntries(Object.entries(step.env).map(([key, value]) => {
      if (!value.startsWith("${{")) return [key, value];
      const input = workflowInputs.get(value);
      assert(input, "Unexpected deployment workflow expression");
      return [key, inputs[input]];
    }));
    // Resolve macOS temp aliases so the CLI's entry-point guard recognizes the path.
    const cli = realpathSync(join(checkout, "scripts/check-release-evidence.mjs"));
    const invoke = inputs => spawnSync(process.execPath, ["--import", fixtureClock, cli], {
      cwd: checkout,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        RELEASE_TEST_NOW_MS: String(now),
        GITHUB_WORKFLOW: "deploy-pages",
        GITHUB_JOB: job,
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        ...inputEnv(inputs),
      },
    });
    const result=invoke({target:"all",branch:"main",home_measurement:"off"});
    assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/1\/1 Mac B Codex/);assert.match(result.stdout,/Claude Code.*NOT qualified/);
    for(const inputs of [{target:"home",branch:"main",home_measurement:"off"},{target:"all",branch:"main",home_measurement:"qualified-home-v1"}]) {
      const negative=invoke(inputs);assert.equal(negative.status,1);assert.match(negative.stderr,/actual all\/main\/off/);
    }
  });
  await t.test("actual exact inline emits shipping-qualified, NOT repo-only, with explicit Claude gap",()=>{
    const r=inlineResult();assert.equal(r.status,0,r.stderr);assert.equal(r.output,"scope=shipping-qualified\n");
    assert.match(r.stdout,/Codex-only; Claude Code coverage NOT qualified/);assert.doesNotMatch(r.stdout,/CI scope: repo-only/);
  });
  for(const file of HOME_OFF_CONTROL_FILES) await t.test(`exact reviewed bytes required: ${file}`,()=>{
    reset();writeFileSync(join(checkout,file),readFileSync(join(checkout,file))+"\n");
    assert.match(checkReleaseEvidence(checkout,ci).join(),/reviewed control bytes/);
  });
  await t.test("modified control digest record cannot claim unchanged file",()=>{
    reset();const e=fixtureEvidence();e.homeOffCodexOnly.controlFiles[HOME_OFF_CONTROL_FILES[0]]=digest("0");writeEvidence(e);
    assert.match(checkReleaseEvidence(checkout,ci).join(),/reviewed control bytes/);
  });
  for(const file of ["apps/home/src/App.tsx","pnpm-lock.yaml","release-evidence/history/thought-canaries-20260924.json"]) {
    await t.test(`no additional shipping or historical delta: ${file}`,()=>{
      reset();const prior=readFileSync(join(checkout,file));writeFileSync(join(checkout,file),Buffer.concat([prior,Buffer.from("\n")]));
      try {assert.match(checkReleaseEvidence(checkout,ci).join(),/finite reviewed/);}finally{writeFileSync(join(checkout,file),prior);}
    });
  }
  await t.test("untracked path cannot enter the exception",()=>{
    reset();const file=join(checkout,"extra.txt");writeFileSync(file,"inert\n");
    try{assert.match(checkReleaseEvidence(checkout,ci).join(),/finite reviewed/);}finally{rmSync(file);}
  });
  await t.test("a shipping rename into an allowed control path cannot hide its deletion",()=>{
    reset();const app=join(checkout,"apps/home/src/App.tsx"),control=join(checkout,"scripts/home-off-codex-only.test.mjs");
    const prior=readFileSync(app);renameSync(app,control);
    const e=fixtureEvidence();e.homeOffCodexOnly.controlFiles["scripts/home-off-codex-only.test.mjs"]=hash(prior);writeEvidence(e);
    try{assert.match(checkReleaseEvidence(checkout,ci).join(),/finite reviewed/);}finally{writeFileSync(app,prior);reset();}
  });
  await t.test("control mode and missing file fail closed",()=>{
    reset();const file=join(checkout,HOME_OFF_CONTROL_FILES[0]);chmodSync(file,0o755);
    assert.match(checkReleaseEvidence(checkout,ci).join(),/mode differ/);reset();rmSync(file);
    assert.match(checkReleaseEvidence(checkout,ci).join(),/unavailable/);
  });
  await t.test("canonical evidence symlink and executable mode fail closed",()=>{
    reset();const file=join(checkout,EVIDENCE_PATH);chmodSync(file,0o755);
    assert.match(checkReleaseEvidence(checkout,ci).join(),/regular non-executable/);chmodSync(file,0o644);
    const external=join(dir,"inert-record.json");copyFileSync(file,external);rmSync(file);symlinkSync(external,file);
    try{assert.match(checkReleaseEvidence(checkout,ci).join(),/regular non-executable/);}finally{rmSync(file);copyFileSync(external,file);}
  });
  await t.test("missing evidence/context cannot acquire repo-only or shipping qualification",()=>{
    reset();const e=fixtureEvidence();delete e.homeOffCodexOnly.originalHttp;writeEvidence(e);
    const r=inlineResult();assert.notEqual(r.status,0);assert.equal(r.output,"");
    reset();assert(checkReleaseEvidence(checkout,{}).length);
  });
  await t.test("historical record cannot qualify this delta; no synthetic entry is written to actual source",()=>{
    reset();writeFileSync(join(checkout,EVIDENCE_PATH),git("show",`${binding.candidateCommit}:${EVIDENCE_PATH}`));
    assert(checkReleaseEvidence(checkout,ci).length);
    assert.deepEqual(readFileSync(join(root,EVIDENCE_PATH)),actualEvidenceBefore);
  });
});
