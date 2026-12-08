import assert from "node:assert/strict";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { onRequest } from "../functions/_middleware.ts";

// Every request is fulfilled before navigation. This inert module is NOT the
// vendor SDK: observe guarded initialization without real SDK/upload execution.
const sdk = "window.inertMeasurementModules = (window.inertMeasurementModules || 0) + 1;";
const out = resolve(process.env.PRIVACY_TEST_OUTPUT ?? "tmp/home-measurement-browser");
await mkdir(out, { recursive: true });
assert.equal(execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier",
  "/Applications/Google Chrome.app/Contents/Info.plist"], { encoding: "utf8" }).trim(), "com.google.Chrome");
const privacy = stripTypeScriptTypes(await readFile("packages/shared/src/privacy.ts", "utf8"));
const design = await readFile("packages/shared/src/design.css", "utf8");
const tokens = await readFile("packages/inshell-shell/src/tokens.css", "utf8");
const env = { PROD: true, DEV: false, MODE: "production", VITE_DEPLOY_ENV: "production",
  VITE_CLOUDFLARE_WEB_ANALYTICS_ENABLED: "true", VITE_CLOUDFLARE_WEB_ANALYTICS_POLICY: "home-document-v1",
  VITE_CLOUDFLARE_WEB_ANALYTICS_SITE_TAG: "1".repeat(32), VITE_CLOUDFLARE_WEB_ANALYTICS_TOKEN: "2".repeat(32) };
const browser = await chromium.launch({ headless: true,
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  args: ["--disable-background-networking", "--disable-component-update", "--disable-sync"] });
const checks = [], errors = [], uploads = [], requests = [];
try {
  for (const scenario of [
    { name: "enabled-home", url: "https://inshell.art/", active: true },
    { name: "enabled-mobile", url: "https://inshell.art/", active: true, mobile: true },
    { name: "restricted-country", url: "https://inshell.art/", country: "DE" },
    { name: "unknown-country", url: "https://inshell.art/", country: "XX" },
    { name: "default-off", url: "https://inshell.art/", overrides: { VITE_CLOUDFLARE_WEB_ANALYTICS_ENABLED: "false" } },
    { name: "unqualified", url: "https://inshell.art/", overrides: { VITE_CLOUDFLARE_WEB_ANALYTICS_POLICY: undefined } },
    { name: "preview", url: "https://preview.inshell.art/" },
    { name: "path", url: "https://inshell.art/path" },
    { name: "thought", url: "https://inshell.art/thought" },
    { name: "docs", url: "https://inshell.art/docs" },
    { name: "query", url: "https://inshell.art/?private=fixture" },
    { name: "fragment", url: "https://inshell.art/#private-fixture" },
    { name: "unsafe-referrer", url: "https://inshell.art/", referrer: "https://inshell.art/thought/123" },
    { name: "excluded", url: "https://inshell.art/", excluded: true },
    { name: "zero-preference", url: "https://inshell.art/", preference: "0", active: true },
    { name: "malformed-preference", url: "https://inshell.art/", preference: "unexpected" },
    { name: "empty-preference", url: "https://inshell.art/", preference: "" },
    { name: "storage-denied", url: "https://inshell.art/", storageDenied: true },
    { name: "automation", url: "https://inshell.art/", automation: true },
  ]) {
    const context = await browser.newContext({ serviceWorkers: "block",
      viewport: scenario.mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36" });
    let sdkLoads = 0;
    await context.route("**/*", async route => {
      const request = route.request(), url = new URL(request.url());
      requests.push({ scenario: scenario.name, method: request.method(), origin: url.origin, path: url.pathname });
      if (url.href === "https://static.cloudflareinsights.com/beacon.min.js") {
        sdkLoads++;
        assert.equal(request.headers().referer, undefined, "SDK fetch must not send referrer");
        return route.fulfill({ contentType: "text/javascript", body: sdk });
      }
      if (url.pathname === "/cdn-cgi/rum" && request.method() === "POST") {
        uploads.push({ scenario: scenario.name, referer: request.headers().referer ?? null,
          body: request.postDataJSON() });
        throw Error("No upload attempt is permitted in the inert fixture");
      }
      if (url.origin !== new URL(scenario.url).origin) throw Error("Unexpected external request: " + url.origin);
      if (url.pathname === "/privacy.js") return route.fulfill({ contentType: "text/javascript", body: privacy });
      if (url.pathname === "/fixture.js") return route.fulfill({ contentType: "text/javascript", body:
        "import {installQualifiedMeasurement, setBrowserExclusion} from '/privacy.js'; window.fixtureInstall=()=>installQualifiedMeasurement(window.fixtureMeasurementEnv); window.fixturePreference=(value)=>setBrowserExclusion(localStorage,value); window.fixtureInstall();" });
      const shell = `<html><head><style>${tokens}\n${design}</style></head><body><h1>Home fixture</h1><a href="/thought">THOUGHT</a><script type="module" src="/fixture.js"></script></body></html>`;
      const incoming = new Request(url);
      Object.defineProperty(incoming, "cf", { value: { country: scenario.country ?? "US" } });
      const response = await onRequest({ request: incoming, env: { ASSETS: { fetch: async () => new Response(shell, { headers: { "content-type": "text/html", "referrer-policy": "no-referrer" } }) } }, next: async () => new Response("", { status: 404 }) });
      return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
    });
    await context.addInitScript(({ scenario, measurementEnv }) => {
      window.fixtureMeasurementEnv = measurementEnv;
      // This is a controlled eligibility simulation, NOT human/native-canary
      // evidence. A separate negative case leaves webdriver true.
      Object.defineProperty(navigator, "webdriver", { get: () => !!scenario.automation });
      if (scenario.excluded) localStorage.setItem("inshell.ga4.excluded.v1", "1");
      if (scenario.preference !== undefined && localStorage.getItem("inshell.ga4.excluded.v1") === null) localStorage.setItem("inshell.ga4.excluded.v1", scenario.preference);
      localStorage.setItem("saved-work-fixture", "retained");
      localStorage.setItem("auth-fixture", "retained");
      localStorage.setItem("reading-fixture", "retained");
      localStorage.setItem("scenario-fixture", "retained");
      window.fixtureStartupWrites = 0;
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function(...args) { window.fixtureStartupWrites++; return setItem.apply(this, args); };
      if (scenario.storageDenied) Storage.prototype.getItem = () => { throw Error("synthetic denial"); };
    }, { scenario, measurementEnv: { ...env, ...scenario.overrides } });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push({ scenario: scenario.name, message: error.message }));
    await page.goto(scenario.url, scenario.referrer ? { referer: scenario.referrer } : {});
    await page.locator("h1").waitFor();
    assert.equal(await page.locator("#inshell-privacy, #inshell-ga4-choice").count(), 0);
    assert.equal(await page.getByRole("button", { name: /exclude|include|privacy/i }).count(), 0);
    assert.equal(await page.evaluate(() => window.fixtureStartupWrites), 0);
    await page.waitForTimeout(250);
    assert.equal(sdkLoads, scenario.active ? 1 : 0, scenario.name);
    if (scenario.active) {
      assert.equal(await page.locator('script[data-cf-beacon]').getAttribute("type"), "module");
      assert.deepEqual(JSON.parse(await page.locator('script[data-cf-beacon]').getAttribute("data-cf-beacon")), { token: "2".repeat(32), spa: false });
      assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "strict-origin");
      assert.equal(await page.evaluate(() => window.fixtureInstall()), false);
      const metrics = await page.evaluate(() => ({ controls: document.querySelectorAll("#inshell-privacy, #inshell-ga4-choice").length,
        viewport: innerWidth, documentWidth: document.documentElement.scrollWidth }));
      assert.equal(metrics.controls, 0); assert.ok(metrics.documentWidth <= metrics.viewport + 1);
      if (scenario.name === "enabled-home" || scenario.name === "enabled-mobile") await page.screenshot({ path: `${out}/${scenario.name}.png` });
      // Private fixture-only edit: not a public control or a live preference.
      assert.equal(await page.evaluate(() => window.fixturePreference(true)), true);
      assert.equal(sdkLoads, 1, "same-document edit does not cancel or reinstall the module");
      await page.reload();
      await page.locator("h1").waitFor();
      assert.equal(sdkLoads, 1, "excluded reload must not reinstall");
      assert.equal(await page.locator('script[data-cf-beacon]').count(), 0);
      assert.equal(await page.evaluate(() => localStorage.getItem("saved-work-fixture")), "retained");
      assert.equal(await page.evaluate(() => localStorage.getItem("auth-fixture")), "retained");
      assert.equal(await page.evaluate(() => window.fixturePreference(false)), true);
      assert.equal(sdkLoads, 1, "removing exclusion does not load in existing document");
      await page.reload();
      await page.locator('script[data-cf-beacon]').waitFor({ state: "attached" });
      assert.equal(sdkLoads, 2, "new eligible document can load after exclusion removal");
      await page.getByRole("link", { name: "THOUGHT", exact: true }).click();
      await page.locator("h1").waitFor();
      assert.equal(await page.locator('script[data-cf-beacon]').count(), 0, "full document departure does not carry SDK to THOUGHT");
      assert.equal(sdkLoads, 2);
      for (const key of ["saved-work-fixture", "auth-fixture", "reading-fixture", "scenario-fixture"]) assert.equal(await page.evaluate(key => localStorage.getItem(key), key), "retained");
      checks.push({ scenario: scenario.name, metrics, privateEditFreshDocument: true, functionalStoragePreserved: true, fullDocumentDepartureExcluded: true });
    } else {
      assert.equal(await page.locator('meta[name="referrer"]').count(), 0, "noneligible policy unchanged");
      if (!scenario.storageDenied) assert.equal(await page.evaluate(() => localStorage.getItem("inshell.ga4.excluded.v1")), scenario.excluded ? "1" : scenario.preference ?? null);
      checks.push({ scenario: scenario.name, loaded: false, publicControls: 0, startupWrites: 0 });
    }
    await context.close();
  }
  assert.deepEqual(uploads, []);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await writeFile(`${out}/REPORT.json`, JSON.stringify({ sdk: "inert local module; no vendor code", checks, errors, uploads, requests,
    actualVendorSends: 0, localInterceptionBeforeNavigation: true, browserClosed: true,
    limitation: "Synthetic eligibility/configuration with inert module, not real SDK, network, live policy/provider or human automation qualification." }, null, 2) + "\n");
}
console.log(JSON.stringify({ checks: checks.length, uploadsIntercepted: uploads.length, actualVendorSends: 0, out }));
