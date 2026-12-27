#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";

// Floors from GitHub alerts 121/122/123/125/126/127/129/130/133/134/137-149. Check the
// resolved graph, not just overrides: a second transitive version must not
// escape the check. js-yaml 4.3.2 fixes GHSA-2883-xcg3-v3hh;
// brace-expansion 5.0.12 fixes GHSA-q2hr-2g5m-vwhr; Axios 1.22.0 covers
// alerts 138-149, GHSA-6746-99mh-37fc (172) and GHSA-26pv-57r2-4g6r (174).
// qs 6.16.1 also fixes GHSA-6pq8-jhm2-2vcw (alert 152).
// follow-redirects 1.16.2 fixes alert 157; systeminformation 5.33.16 covers
// alerts 154-156. These floors do not waive unrelated advisories.
export function dependencySecurityErrors(lock) {
  if (!lock || lock.lockfileVersion !== "9.0" || !lock.packages || !lock.snapshots) return ["Expected a complete pnpm v9 lockfile."];
  const errors = [];
  for (const key of new Set([...Object.keys(lock.packages), ...Object.keys(lock.snapshots)])) {
    const match = /^(@humanfs\/node|browserslist|nanoid|postcss|js-yaml|extract-zip|axios|brace-expansion|qs|follow-redirects|systeminformation)@([^(:]+)/.exec(key);
    if (!match) continue;
    const [, name, version] = match;
    const numeric = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    const [major, minor, patch] = numeric ? numeric.slice(1).map(Number) : [];
    const atLeast = (requiredMajor, requiredMinor, requiredPatch) =>
      major > requiredMajor ||
      (major === requiredMajor && (minor > requiredMinor || (minor === requiredMinor && patch >= requiredPatch)));
    const safe = numeric && (
      (name === "@humanfs/node" && atLeast(0, 16, 8)) ||
      (name === "browserslist" && atLeast(4, 28, 7)) ||
      (name === "nanoid" && ((major === 3 && atLeast(3, 3, 18)) || (major === 5 && atLeast(5, 1, 6)))) ||
      (name === "postcss" && major === 8 && atLeast(8, 5, 23)) ||
      (name === "js-yaml" && major === 4 && atLeast(4, 3, 2)) ||
      (name === "axios" && major === 1 && atLeast(1, 22, 0)) ||
      (name === "brace-expansion" && major === 5 && atLeast(5, 0, 12)) ||
      (name === "qs" && major === 6 && atLeast(6, 16, 1)) ||
      (name === "follow-redirects" && major === 1 && atLeast(1, 16, 2)) ||
      (name === "systeminformation" && major === 5 && atLeast(5, 33, 16))
    );
    if (!safe) errors.push(`${name}@${version}: vulnerable or unreviewed version; review the advisory before changing this guard.`);
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const lock = load(readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8"));
  const errors = dependencySecurityErrors(lock);
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
  else console.log("Scoped dependency security floors pass; separate advisories may remain. This is not a complete vulnerability audit.");
}
