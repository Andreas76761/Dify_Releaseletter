// Rule-engine tests for the Releaseletter checker.
//
// The app is a single HTML file whose logic is DOM-coupled, so instead of
// duplicating the rules we load the real <script> into a vm sandbox with a
// minimal DOM stub and assert against the actual functions. No dependencies —
// runs on plain Node (node tests/rule-engine.test.mjs).

import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(__dirname, "..", "app", "releaseletter-pruefer.html");
const html = fs.readFileSync(APP, "utf8");

// --- pick the main application script (skip the embedded application/json) ---
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
let code = "";
for (const s of scripts) {
  if (/application\/json/.test(s[1])) continue;
  if (s[2].length > code.length) code = s[2];
}
assert.ok(code.length > 1000, "main application script found");

// --- minimal DOM / browser stub so the file can define + self-init headless ---
function makeEl() {
  return {
    value: "", innerHTML: "", textContent: "", lang: "", hidden: false, files: [],
    style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
    addEventListener() {}, removeEventListener() {}, appendChild() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; }, focus() {}, scrollIntoView() {}, click() {},
    getContext() { return null; }, setSelectionRange() {},
  };
}
const doc = {
  getElementById() { return makeEl(); },
  querySelector() { return makeEl(); },
  querySelectorAll() { return []; },
  createElement() { return makeEl(); },
  documentElement: makeEl(), body: makeEl(), title: "",
};
const storage = (() => {
  let m = {};
  return {
    getItem: (k) => (k in m ? m[k] : null),
    setItem: (k, v) => { m[k] = String(v); },
    removeItem: (k) => { delete m[k]; },
    clear() { m = {}; },
  };
})();
const win = { claude: null, matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, location: {} };

const sandbox = {
  document: doc, window: win, self: win, localStorage: storage,
  navigator: { language: "de" },
  alert() {}, setTimeout() { return 0; }, clearTimeout() {}, setInterval() { return 0; }, clearInterval() {},
  console, TextDecoder, TextEncoder, Intl,
};
sandbox.globalThis = sandbox;

// expose the functions under test
const harness = code + "\n;globalThis.__API={extract,analyze,computeAnalysis,detectPII,verdictOf,whitelistWords,WHITELIST_DEFAULT};";
vm.createContext(sandbox);
vm.runInContext(harness, sandbox, { filename: "app-script.js" });
const A = sandbox.__API;
assert.ok(A && typeof A.analyze === "function", "API exposed");

// --- tiny test runner ---
let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log("  ✓ " + name); }
  catch (e) { fail++; console.error("  ✗ " + name + "\n      " + (e && e.message || e)); }
}

const JIRA = [
  "Projekt: DOT ONESCM",
  "Vorgang: ONESCM-10263",
  "Zusammenfassung: Contract Preview PDF when vehicle data not available",
  "Typ: Test",
  "Status: Reviewed",
  "Autor: Max Mustermann",
  "Erstellt: 05/Feb/24",
  "Betrifft Version(en): Keine",
  "Lösungsversion(en): Keine",
  "Verknüpfungen: is cloned by ONESCM-14533",
].join("\n");

const DIFY_BAD = [
  "Release Letter — New feature for Contract Preview.",
  "Status: Release Candidate / Validation Phase.",
  "Release: PI 2024.4.",
  "Scope includes ONESCM-14533.",
  "Prepared by Max Mustermann, contact max.mustermann@example.com.",
  "Built on oneSCM and Dify.",
].join(" ");

console.log("extract()");
test("parses ticket / type / status", () => {
  const f = A.extract(JIRA);
  assert.equal(f.ticket, "ONESCM-10263");
  assert.match(f.typ, /test/i);
  assert.equal(f.status, "Reviewed");
});

console.log("analyze()");
test("flags Test→Feature as a fail", () => {
  const f = A.extract(JIRA);
  const findings = A.analyze(f, DIFY_BAD);
  assert.ok(findings.some((x) => x.sev === "fail"), "has a fail finding");
});
test("clean letter has no fail", () => {
  const f = A.extract(JIRA);
  const clean = "Testfall / Validierung zu ONESCM-10263. Status: Reviewed. Release: PI TBD.";
  const findings = A.analyze(f, clean);
  assert.ok(!findings.some((x) => x.sev === "fail"), "no fail finding on a clean letter");
});

console.log("detectPII()");
test("flags email and person name, not whitelisted product terms", () => {
  const f = A.extract(JIRA);
  const ranges = A.detectPII(DIFY_BAD, f, JIRA);
  const hit = ranges.map((r) => DIFY_BAD.slice(r.start, r.end));
  assert.ok(hit.includes("max.mustermann@example.com"), "email flagged");
  assert.ok(hit.some((x) => /Max Mustermann/.test(x)), "name flagged");
  assert.ok(!hit.some((x) => /^oneSCM$|^Dify$/.test(x)), "whitelisted terms not flagged");
});
test("VIN only when letters+digits mix", () => {
  const notVin = "Code ABCDEFGHJKLMNPRST here.";          // 17 letters, no digit
  const realVin = "VIN WDB1234567890ABCD here.";           // 17 mixed
  assert.equal(A.detectPII(notVin, {}, "").length, 0, "17-letter token is not a VIN");
  assert.ok(A.detectPII(realVin, {}, "").some((r) => realVin.slice(r.start, r.end) === "WDB1234567890ABCD"), "real VIN flagged");
});

console.log("computeAnalysis()");
test("verdict block when fail or PII present", () => {
  const a = A.computeAnalysis(JIRA, DIFY_BAD);
  assert.equal(a.verdict, "block");
  assert.ok(a.phantomIds.includes("ONESCM-14533"), "phantom id detected");
});
test("verdict none when no Dify letter", () => {
  const a = A.computeAnalysis(JIRA, "");
  assert.equal(a.noDify, true);
  assert.equal(a.verdict, "none");
});
test("verdictOf: warn-only is conditional", () => {
  assert.equal(A.verdictOf({ fail: 0, warn: 2, hint: 0, pass: 1 }, 0), "cond");
  assert.equal(A.verdictOf({ fail: 0, warn: 0, hint: 0, pass: 3 }, 0), "ok");
  assert.equal(A.verdictOf({ fail: 0, warn: 0, hint: 0, pass: 3 }, 1), "block");
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
