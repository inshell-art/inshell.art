#!/usr/bin/env node
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_REPO = "inshell-art/inshell.art";
const DEFAULT_BRANCH = "main";
const DEFAULT_OUTPUT = ".ops/dev-quality/status.json";
const DEFAULT_RUNS_DIR = ".ops/dev-quality/runs";
const DEFAULT_MAX_ACTION_RUNS = 50;
const DEFAULT_STALE_AFTER_SECONDS = 30 * 60 * 60;
const MAX_BUFFER = 20 * 1024 * 1024;
const CONTRACT = "dev-github-quality-loop-contract";
const CONTRACT_VERSION = 1;

const checked = ["github_branch_head", "actions", "dependabot", "code_scanning", "secret_scanning"];
const opsAlertMapping = {
  blocked: "dev.github_quality.blocked",
  stale: "dev.github_quality.stale",
  securityCritical: "dev.github_quality.security_critical",
};

const parseArgs = (argv) => {
  const args = {
    repo: process.env.GITHUB_REPOSITORY || DEFAULT_REPO,
    branch: process.env.INSHELL_DEV_QUALITY_BRANCH || DEFAULT_BRANCH,
    output: process.env.INSHELL_DEV_QUALITY_STATUS || DEFAULT_OUTPUT,
    runsDir: process.env.INSHELL_DEV_QUALITY_RUNS_DIR || DEFAULT_RUNS_DIR,
    maxActionRuns: DEFAULT_MAX_ACTION_RUNS,
    staleAfterSeconds: DEFAULT_STALE_AFTER_SECONDS,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--repo" && next) {
      args.repo = next;
      index += 1;
    } else if (arg === "--branch" && next) {
      args.branch = next;
      index += 1;
    } else if (arg === "--output" && next) {
      args.output = next;
      index += 1;
    } else if (arg === "--runs-dir" && next) {
      args.runsDir = next;
      index += 1;
    } else if (arg === "--max-action-runs" && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        args.maxActionRuns = parsed;
      }
      index += 1;
    } else if (arg === "--stale-after-seconds" && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        args.staleAfterSeconds = parsed;
      }
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return args;
};

const printHelp = () => {
  console.log(`DEV GitHub quality loop

Usage:
  pnpm run quality:github -- [options]

Options:
  --repo <owner/name>          GitHub repository. Default: ${DEFAULT_REPO}
  --branch <branch>           Default branch to inspect. Default: ${DEFAULT_BRANCH}
  --output <path>             Status JSON path. Default: ${DEFAULT_OUTPUT}
  --runs-dir <path>           Markdown run notes directory. Default: ${DEFAULT_RUNS_DIR}
  --max-action-runs <number>  Completed workflow runs to inspect. Default: ${DEFAULT_MAX_ACTION_RUNS}
  --stale-after-seconds <n>   Freshness window OPS should use. Default: ${DEFAULT_STALE_AFTER_SECONDS}
`);
};

const isoForFile = (date) =>
  date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

const compactError = (error) => {
  const status = error?.status ?? error?.code ?? null;
  const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : "";
  const stdout = typeof error?.stdout === "string" ? error.stdout.trim() : "";
  const message = stderr || stdout || error?.message || String(error);
  return {
    status,
    message: message.split("\n").slice(0, 4).join(" "),
  };
};

const recordArray = (data) => Array.isArray(data) && data.every((entry) =>
  entry !== null && typeof entry === "object" && !Array.isArray(entry));

const ghApi = async (endpoint, validResponse) => {
  try {
    const { stdout } = await execFileAsync("gh", ["api", endpoint], {
      env: {
        ...process.env,
        GH_TOKEN: process.env.GH_TOKEN || process.env.GITHUB_TOKEN,
      },
      maxBuffer: MAX_BUFFER,
    });
    let data;
    try {
      data = JSON.parse(stdout);
    } catch {
      // Do not retain response-body excerpts (especially from security APIs).
      throw new Error("GitHub API response was not valid JSON.");
    }
    if (!validResponse(data)) {
      throw new Error("GitHub API response did not match the required shape.");
    }
    return { ok: true, data };
  } catch (error) {
    return {
      ok: false,
      error: compactError(error),
    };
  }
};

const normalizeSeverity = (value, fallback = "medium") => {
  const normalized = typeof value === "string" ? value.toLowerCase() : "";
  if (normalized === "critical") return "critical";
  if (normalized === "high" || normalized === "error") return "high";
  if (normalized === "medium" || normalized === "moderate" || normalized === "warning") return "medium";
  if (normalized === "low" || normalized === "note") return "low";
  return fallback;
};

const issue = ({ kind, severity = "medium", summary, url, details = {} }) => ({
  kind,
  severity: normalizeSeverity(severity),
  summary,
  ...(url ? { url } : {}),
  ...(Object.keys(details).length ? { details } : {}),
});

export const selectCurrentHeadWorkflowRuns = ({ workflowRuns, branchHeadSha }) => {
  const runs = Array.isArray(workflowRuns) ? workflowRuns : [];
  if (!branchHeadSha) {
    return {
      currentHeadRuns: runs,
      ignoredStaleRuns: [],
    };
  }

  const currentHeadRuns = [];
  const ignoredStaleRuns = [];
  for (const run of runs) {
    if (run.head_sha === branchHeadSha) {
      currentHeadRuns.push(run);
    } else {
      ignoredStaleRuns.push(run);
    }
  }

  return {
    currentHeadRuns,
    ignoredStaleRuns,
  };
};

export const latestWorkflowRuns = (workflowRuns) => {
  const latestByWorkflow = new Map();
  for (const run of workflowRuns) {
    const key = run.workflow_id ?? run.name ?? run.path ?? run.id;
    if (!latestByWorkflow.has(key)) {
      latestByWorkflow.set(key, run);
    }
  }
  return Array.from(latestByWorkflow.values());
};

const inspectBranchHead = async ({ repo, branch }) => {
  const response = await ghApi(`repos/${repo}/branches/${encodeURIComponent(branch)}`,
    (data) => typeof data?.commit?.sha === "string" && data.commit.sha.trim().length > 0);
  if (!response.ok) {
    return {
      sha: null,
      readError: {
        kind: "github_branch_head",
        summary: `Unable to read current GitHub branch head for ${branch}.`,
        error: response.error,
      },
    };
  }

  const sha = response.data?.commit?.sha;
  if (!sha) {
    return {
      sha: null,
      readError: {
        kind: "github_branch_head",
        summary: `GitHub branch ${branch} did not return a commit SHA.`,
        error: {
          status: null,
          message: "Missing commit.sha in branch response.",
        },
      },
    };
  }

  return { sha, readError: null };
};

const inspectActions = async ({ repo, branch, maxActionRuns, branchHeadSha }) => {
  const endpoint =
    `repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=${maxActionRuns}`;
  const response = await ghApi(endpoint, (data) => recordArray(data?.workflow_runs));
  if (!response.ok) {
    return {
      issues: [],
      readError: {
        kind: "github_actions",
        summary: `Unable to read completed GitHub Actions runs for ${branch}.`,
        error: response.error,
      },
    };
  }

  const workflowRuns = Array.isArray(response.data?.workflow_runs) ? response.data.workflow_runs : [];
  const { currentHeadRuns, ignoredStaleRuns } = selectCurrentHeadWorkflowRuns({
    workflowRuns,
    branchHeadSha,
  });
  const latestRuns = latestWorkflowRuns(currentHeadRuns);

  const badConclusions = new Set(["failure", "timed_out", "action_required", "startup_failure"]);
  const issues = [];
  for (const run of latestRuns) {
    if (!badConclusions.has(run.conclusion)) {
      continue;
    }

    issues.push(issue({
      kind: "github_actions",
      severity: run.conclusion === "failure" ? "medium" : "high",
      summary: `${run.name || "workflow"} ${run.conclusion} on ${branch}`,
      url: run.html_url,
      details: {
        runId: run.id,
        workflowId: run.workflow_id,
        event: run.event,
        displayTitle: run.display_title,
        createdAt: run.created_at,
        updatedAt: run.updated_at,
        headSha: run.head_sha,
        currentBranchHeadSha: branchHeadSha,
      },
    }));
  }

  return {
    issues,
    readError: null,
    diagnostics: {
      kind: "actions",
      branchHeadSha,
      completedRunsRead: workflowRuns.length,
      currentHeadRunsRead: currentHeadRuns.length,
      ignoredStaleRuns: ignoredStaleRuns.length,
    },
  };
};

const inspectDependabot = async ({ repo }) => {
  const response = await ghApi(`repos/${repo}/dependabot/alerts?state=open&per_page=100`, recordArray);
  if (!response.ok) {
    return {
      issues: [],
      readError: {
        kind: "dependabot",
        summary: "Unable to read Dependabot alerts.",
        error: response.error,
      },
    };
  }

  const alerts = Array.isArray(response.data) ? response.data : [];
  return {
    issues: alerts.map((alert) => issue({
      kind: "dependabot",
      severity: alert.security_advisory?.severity,
      summary: `${alert.dependency?.package?.name || "dependency"}: ${alert.security_advisory?.summary || "open Dependabot alert"}`,
      url: alert.html_url,
      details: {
        number: alert.number,
        package: alert.dependency?.package?.name,
        ecosystem: alert.dependency?.package?.ecosystem,
        vulnerableManifestPath: alert.dependency?.manifest_path,
      },
    })),
    readError: null,
  };
};

const inspectCodeScanning = async ({ repo }) => {
  const response = await ghApi(`repos/${repo}/code-scanning/alerts?state=open&per_page=100`, recordArray);
  if (!response.ok) {
    return {
      issues: [],
      readError: {
        kind: "code_scanning",
        summary: "Unable to read code scanning alerts.",
        error: response.error,
      },
    };
  }

  const alerts = Array.isArray(response.data) ? response.data : [];
  return {
    issues: alerts.map((alert) => issue({
      kind: "code_scanning",
      severity: alert.rule?.security_severity_level || alert.rule?.severity,
      summary: `${alert.rule?.id || "code-scanning"}: ${alert.rule?.description || alert.rule?.name || "open code scanning alert"}`,
      url: alert.html_url,
      details: {
        number: alert.number,
        tool: alert.tool?.name,
        state: alert.state,
      },
    })),
    readError: null,
  };
};

const inspectSecretScanning = async ({ repo }) => {
  const response = await ghApi(`repos/${repo}/secret-scanning/alerts?state=open&per_page=100`, recordArray);
  if (!response.ok) {
    return {
      issues: [],
      readError: {
        kind: "secret_scanning",
        summary: "Unable to read secret scanning alerts.",
        error: response.error,
      },
    };
  }

  const alerts = Array.isArray(response.data) ? response.data : [];
  return {
    issues: alerts.map((alert) => issue({
      kind: "secret_scanning",
      severity: "critical",
      summary: `${alert.secret_type_display_name || alert.secret_type || "secret"}: open secret scanning alert`,
      url: alert.html_url,
      details: {
        number: alert.number,
        state: alert.state,
        resolution: alert.resolution,
      },
    })),
    readError: null,
  };
};

const writeJson = async (filePath, value) => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
};

const severityLabel = (severity) => `【${severity}】`;

const buildOpsAlerts = ({ openIssues, readErrors }) => {
  const alerts = [];
  if (openIssues.length || readErrors.length) {
    alerts.push({
      key: opsAlertMapping.blocked,
      severity: openIssues.some((entry) => entry.severity === "critical") ? "critical" : "medium",
      summary: "DEV quality loop found a repo-quality issue or read error.",
    });
  }

  const criticalIssues = openIssues.filter((entry) => entry.severity === "critical");
  if (criticalIssues.length) {
    alerts.push({
      key: opsAlertMapping.securityCritical,
      severity: "critical",
      summary: "DEV quality loop found a critical security-class issue.",
      count: criticalIssues.length,
    });
  }

  return alerts;
};

const writeRunNote = async ({ runsDir, startedAt, status }) => {
  await mkdir(runsDir, { recursive: true });
  const filePath = path.join(runsDir, `${isoForFile(new Date(startedAt))}.md`);
  const lines = [
    "# DEV GitHub Quality Loop",
    "",
    `Repo: ${status.repo}`,
    `Branch: ${status.lastRun.branch}`,
    `Started: ${status.lastRun.startedAt}`,
    `Finished: ${status.lastRun.finishedAt}`,
    `Status: ${status.lastRun.status}`,
    `Workflow run: ${status.lastRun.workflowRunUrl || "-"}`,
    `OPS stale after: ${status.ops.staleAfterSeconds}s`,
    "",
    "## Checked",
    "",
    ...status.lastRun.checked.map((entry) => `- ${entry}`),
    "",
    "## Open Issues",
    "",
    ...(status.lastRun.openIssues.length
      ? status.lastRun.openIssues.map((entry) =>
          `- ${severityLabel(entry.severity)} ${entry.kind}: ${entry.summary}${entry.url ? ` ${entry.url}` : ""}`)
      : ["None."]),
    "",
    "## Read Errors",
    "",
    ...(status.lastRun.readErrors.length
      ? status.lastRun.readErrors.map((entry) =>
          `- ${entry.kind}: ${entry.summary} ${entry.error?.message || ""}`.trim())
      : ["None."]),
    "",
    "## OPS Alerts",
    "",
    ...(status.ops.activeAlerts.length
      ? status.ops.activeAlerts.map((entry) => `- ${severityLabel(entry.severity)} ${entry.key}: ${entry.summary}`)
      : ["None."]),
    "",
    "## Repairs",
    "",
    ...(status.lastRun.repairs.length
      ? status.lastRun.repairs.map((entry) => `- ${entry.summary || JSON.stringify(entry)}`)
      : ["None. This loop records repo-quality state; DEV patches safe repo-local issues on staging from this report."]),
    "",
  ];

  await writeFile(filePath, `${lines.join("\n")}\n`);
  return filePath;
};

const workflowRunUrl = () => {
  if (!process.env.GITHUB_SERVER_URL || !process.env.GITHUB_REPOSITORY || !process.env.GITHUB_RUN_ID) {
    return null;
  }
  return `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
};

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = new Date();
  const branchHead = await inspectBranchHead(args);

  const results = await Promise.all([
    inspectActions({ ...args, branchHeadSha: branchHead.sha }),
    inspectDependabot(args),
    inspectCodeScanning(args),
    inspectSecretScanning(args),
  ]);

  const openIssues = results.flatMap((result) => result.issues);
  const readErrors = [
    ...(branchHead.readError ? [branchHead.readError] : []),
    ...results.flatMap((result) => result.readError ? [result.readError] : []),
  ];
  const diagnostics = Object.fromEntries(
    results
      .filter((result) => result.diagnostics)
      .map((result) => [result.diagnostics.kind || "actions", result.diagnostics])
  );
  const finishedAt = new Date();
  const runStatus = openIssues.length || readErrors.length ? "blocked" : "ok";
  const activeAlerts = buildOpsAlerts({ openIssues, readErrors });

  const status = {
    version: 1,
    contract: CONTRACT,
    contractVersion: CONTRACT_VERSION,
    repo: args.repo,
    updatedAt: finishedAt.toISOString(),
    mode: "observe-and-repair",
    ownership: {
      dev: "repo-local quality fixes on staging",
      ops: "freshness and blocked/critical monitoring",
      operator: "main merge approval",
    },
    ops: {
      staleAfterSeconds: args.staleAfterSeconds,
      activeAlerts,
      alertMapping: opsAlertMapping,
      resolution: {
        [opsAlertMapping.blocked]: "Clears after the repo-local fix is merged to main and DEV quality reports ok.",
        [opsAlertMapping.stale]: "Clears when DEV publishes a fresh readable status.",
        [opsAlertMapping.securityCritical]: "Clears when DEV quality no longer reports the critical security issue.",
      },
    },
    lastRun: {
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      status: runStatus,
      branch: args.branch,
      branchHeadSha: branchHead.sha,
      workflowRunUrl: workflowRunUrl(),
      checked,
      openIssues,
      readErrors,
      diagnostics,
      repairs: [],
      repairPolicy: "DEV patches safe repo-local issues on staging from this status. The loop does not mutate provider accounts, secrets, billing, Cloudflare, or OPS config.",
    },
  };

  await writeJson(args.output, status);
  const runNotePath = await writeRunNote({
    runsDir: args.runsDir,
    startedAt: startedAt.toISOString(),
    status,
  });

  console.log(`DEV GitHub quality loop status: ${runStatus}`);
  console.log(`status: ${args.output}`);
  console.log(`run note: ${runNotePath}`);

  if (openIssues.length) {
    for (const entry of openIssues) {
      console.log(`- ${severityLabel(entry.severity)} ${entry.kind}: ${entry.summary}`);
    }
  }
  if (readErrors.length) {
    for (const entry of readErrors) {
      console.log(`- read error ${entry.kind}: ${entry.summary}`);
    }
    // Status and run note must exist before the job fails. Open findings alone
    // remain a separate blocked status, not evidence of reader/auth failure.
    process.exitCode = 1;
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error?.stack || error?.message || String(error));
    process.exit(1);
  });
}
