// The migration image's vulnerability exception policy
// (.github/scripts/trivy-exception-policy.mjs with
// .github/trivy/migrate-exceptions.json), run as CI runs it, against Trivy
// JSON reports in the format of Trivy 0.77.0 image scans. It must accept
// exactly the two approved findings until 2027-01-17 inclusive, only in a
// report of exactly the expected image and digest, and fail closed on
// everything else. No network, no Docker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPOSITORY_ROOT } from "../permissionManifest.ts";

const SCRIPT = path.join(REPOSITORY_ROOT, ".github/scripts/trivy-exception-policy.mjs");
const POLICY = path.join(REPOSITORY_ROOT, ".github/trivy/migrate-exceptions.json");
const TODAY = "2026-12-18";
// The CI identity: the local image and its Docker image ID.
const IMAGE = "receiveflow-migrate:ci";
const IMAGE_ID = `sha256:${"1".repeat(64)}`;
// The publishing identity: the pushed digest.
const PUSHED = `ghcr.io/owner/receiveflow-migrate@sha256:${"a".repeat(64)}`;

type Vulnerability = { VulnerabilityID: string; PkgName: string; InstalledVersion: string; Severity: string; PkgPath?: string };
type Result = { Target: string; Class: string; Type: string; Vulnerabilities?: Vulnerability[] };

const vuln = (VulnerabilityID: string, PkgName: string, InstalledVersion: string, Severity = "HIGH"): Vulnerability => ({
  VulnerabilityID,
  PkgName,
  InstalledVersion,
  Severity,
  PkgPath: `app/node_modules/${PkgName}/package.json`,
});
const DEEPMERGE = vuln("CVE-2026-40345", "deepmerge-ts", "7.1.5");
const EFFECT = vuln("CVE-2026-121707", "effect", "3.20.0");
const OS_RESULT: Result = { Target: "receiveflow-migrate:ci (debian 12.13)", Class: "os-pkgs", Type: "debian" };

const report = (vulnerabilities: Vulnerability[], extra: Record<string, unknown> = {}, results?: Result[]) => ({
  SchemaVersion: 2,
  ArtifactName: IMAGE,
  ArtifactType: "container_image",
  Metadata: { ImageID: IMAGE_ID, RepoTags: [IMAGE] },
  Results: results ?? [OS_RESULT, { Target: "Node.js", Class: "lang-pkgs", Type: "node-pkg", Vulnerabilities: vulnerabilities }],
  ...extra,
});

function run(reportContent: unknown, options: { today?: string; policy?: unknown; summary?: boolean; args?: string[]; identity?: string[] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "trivy-policy-"));
  try {
    const reportFile = path.join(dir, "report.json");
    writeFileSync(reportFile, typeof reportContent === "string" ? reportContent : JSON.stringify(reportContent));
    let policyFile = POLICY;
    if (options.policy !== undefined) {
      policyFile = path.join(dir, "policy.json");
      writeFileSync(policyFile, JSON.stringify(options.policy));
    }
    const summaryFile = path.join(dir, "summary.md");
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    if (options.summary) env.GITHUB_STEP_SUMMARY = summaryFile;
    const identity = options.identity ?? ["--image", IMAGE, "--image-id", IMAGE_ID];
    const args = options.args ?? ["--policy", policyFile, "--report", reportFile, "--today", options.today ?? TODAY, ...identity];
    const child = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
    const summary = options.summary ? readFileSync(summaryFile, "utf8") : "";
    return { status: child.status, out: child.stdout + child.stderr, summary };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const approvedPolicy = () => JSON.parse(readFileSync(POLICY, "utf8")) as Record<string, unknown> & { exceptions: Record<string, string>[] };

test("the committed policy is exactly the approved one: two findings, migrate image only, until 2027-01-17", () => {
  assert.deepEqual(approvedPolicy(), {
    image: "receiveflow-migrate",
    approved: "2026-12-18",
    expires: "2027-01-17",
    document: "docs/security-risk-assessment.md",
    exceptions: [
      { id: "CVE-2026-40345", package: "deepmerge-ts", version: "7.1.5", severity: "HIGH" },
      { id: "CVE-2026-121707", package: "effect", version: "3.20.0", severity: "HIGH" },
    ],
  });
});

test("exactly the two approved findings: passes, and shows both as temporarily accepted risks", () => {
  const { status, out, summary } = run(report([DEEPMERGE, EFFECT]), { summary: true });
  assert.equal(status, 0, out);
  assert.match(out, /TEMPORARILY ACCEPTED until 2027-01-17: CVE-2026-40345 in deepmerge-ts 7\.1\.5 \(HIGH\)/);
  assert.match(out, /TEMPORARILY ACCEPTED until 2027-01-17: CVE-2026-121707 in effect 3\.20\.0 \(HIGH\)/);
  assert.equal(out.match(/^::warning::Temporarily accepted risk until 2027-01-17 \(docs\/security-risk-assessment\.md\)/gm)?.length, 2);
  assert.doesNotMatch(out, /::error::/);
  assert.match(out, /Policy: PASS$/m);
  assert.match(summary, /\| CVE-2026-40345 \| deepmerge-ts \| 7\.1\.5 \| HIGH \| Temporarily accepted until 2027-01-17 \|/);
  assert.match(summary, /\| CVE-2026-121707 \| effect \| 3\.20\.0 \| HIGH \| Temporarily accepted until 2027-01-17 \|/);
});

const failures: [string, ReturnType<typeof report>, RegExp][] = [
  ["an unexpected HIGH finding in another package", report([DEEPMERGE, EFFECT, vuln("GHSA-3f6p-5ww8-9rcr", "mysql2", "3.15.3")]), /unexpected: GHSA-3f6p-5ww8-9rcr in mysql2 3\.15\.3 \(HIGH\)/],
  ["an unexpected CRITICAL finding in an OS package", report([], {}, [{ ...OS_RESULT, Vulnerabilities: [vuln("CVE-2026-1", "libssl3", "3.0.17-1", "CRITICAL")] }, { Target: "Node.js", Class: "lang-pkgs", Type: "node-pkg", Vulnerabilities: [DEEPMERGE, EFFECT] }]), /unexpected: CVE-2026-1 in libssl3 3\.0\.17-1 \(CRITICAL\)/],
  ["an approved package at another installed version", report([DEEPMERGE, { ...EFFECT, InstalledVersion: "3.20.1" }]), /unexpected: CVE-2026-121707 in effect 3\.20\.1[\s\S]*matches no finding.*effect 3\.20\.0/],
  ["an approved vulnerability under another ID", report([{ ...DEEPMERGE, VulnerabilityID: "CVE-2026-99999" }, EFFECT]), /unexpected: CVE-2026-99999 in deepmerge-ts[\s\S]*matches no finding.*CVE-2026-40345/],
  ["an additional vulnerability in an approved package", report([DEEPMERGE, EFFECT, vuln("CVE-2026-55555", "effect", "3.20.0")]), /unexpected: CVE-2026-55555 in effect 3\.20\.0 \(HIGH\)/],
  ["an approved finding with another severity", report([DEEPMERGE, { ...EFFECT, Severity: "CRITICAL" }]), /unexpected: CVE-2026-121707 in effect 3\.20\.0 \(CRITICAL\)/],
  ["an approved finding that disappeared", report([DEEPMERGE]), /matches no finding \(fixed or changed\?\): CVE-2026-121707 in effect 3\.20\.0/],
  ["an approved finding that appears twice", report([DEEPMERGE, EFFECT, { ...EFFECT, PkgPath: "app/node_modules/prisma/node_modules/effect/package.json" }]), /matches 2 findings, exactly 1 expected: CVE-2026-121707/],
  ["no findings at all", report([]), /matches no finding.*CVE-2026-40345[\s\S]*matches no finding.*CVE-2026-121707/],
];
for (const [name, content, message] of failures) {
  test(`fails on ${name}`, () => {
    const { status, out } = run(content);
    assert.equal(status, 1, out);
    assert.match(out, message);
    assert.match(out, /Policy: FAIL$/m);
  });
}

test("expiry: accepted through 2027-01-17 UTC, refused from 2027-01-18, with a warning in the last 7 days", () => {
  const on = (today: string) => run(report([DEEPMERGE, EFFECT]), { today });
  assert.equal(on("2027-01-09").status, 0);
  assert.doesNotMatch(on("2027-01-09").out, /expire after 2027-01-17 \(/);
  assert.match(on("2027-01-10").out, /::warning::the exceptions expire after 2027-01-17 \(7 day\(s\) left\)/);
  const last = on("2027-01-17");
  assert.equal(last.status, 0, last.out);
  assert.match(last.out, /\(0 day\(s\) left\)/);
  for (const today of ["2027-01-18", "2027-06-01"]) {
    const expired = on(today);
    assert.equal(expired.status, 1, today);
    assert.match(expired.out, /::error::the exceptions expired after 2027-01-17; none apply/);
    assert.match(expired.out, /UNEXPECTED: CVE-2026-40345[\s\S]*UNEXPECTED: CVE-2026-121707/, "both are still shown");
    assert.doesNotMatch(expired.out, /TEMPORARILY ACCEPTED/);
  }
});

const badReports: [string, unknown, RegExp][] = [
  ["a file that isn't JSON", "not json", /cannot read the policy or report/],
  ["another report format", report([DEEPMERGE, EFFECT], { SchemaVersion: 1 }), /not a Trivy JSON report/],
  ["a filesystem scan", report([DEEPMERGE, EFFECT], { ArtifactType: "filesystem" }), /not an image scan/],
  ["the API image's report", report([DEEPMERGE, EFFECT], { ArtifactName: "receiveflow-api:ci" }), /scans receiveflow-api:ci, not receiveflow-migrate:ci/],
  ["a report without Results", report([DEEPMERGE, EFFECT], { Results: undefined }), /Results is missing/],
  ["a finding without a package name", report([DEEPMERGE, EFFECT, { ...EFFECT, PkgName: "" }]), /finding without ID, package, version or severity/],
];
for (const [name, content, message] of badReports) {
  test(`fails on ${name}`, () => {
    const { status, out } = run(content);
    assert.equal(status, 1, out);
    assert.match(out, message);
  });
}

// --- Image identity: the report must be of exactly the expected image and digest ------------------

const ci = ["--image", IMAGE, "--image-id", IMAGE_ID];
const published = ["--image", PUSHED, "--repo-digest", PUSHED];
const pushedReport = (metadata: Record<string, unknown>) =>
  report([DEEPMERGE, EFFECT], { ArtifactName: PUSHED, Metadata: { ImageID: `sha256:${"2".repeat(64)}`, ...metadata } });

test("CI: the report's Metadata.ImageID must be the Docker image ID of receiveflow-migrate:ci", () => {
  assert.equal(run(report([DEEPMERGE, EFFECT]), { identity: ci }).status, 0, "matching image ID");
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["another image ID", { Metadata: { ImageID: `sha256:${"3".repeat(64)}` } }, /image ID sha256:3{64} is not the expected sha256:1{64}/],
    ["no image ID", { Metadata: { RepoTags: [IMAGE] } }, /image ID \(none\) is not the expected/],
    ["no Metadata", { Metadata: undefined }, /image ID \(none\) is not the expected/],
    ["another artifact name with the same ID", { ArtifactName: "other/receiveflow-migrate:ci" }, /scans other\/receiveflow-migrate:ci, not receiveflow-migrate:ci/],
  ];
  for (const [name, extra, message] of cases) {
    const { status, out } = run(report([DEEPMERGE, EFFECT], extra), { identity: ci });
    assert.equal(status, 1, name);
    assert.match(out, message, name);
    assert.doesNotMatch(out, /TEMPORARILY ACCEPTED/, `${name}: nothing accepted from an unverified report`);
  }
});

test("publishing: the report's Metadata.RepoDigests must be exactly the pushed digest", () => {
  assert.equal(run(pushedReport({ RepoDigests: [PUSHED] }), { identity: published }).status, 0, "matching digest");
  const other = `ghcr.io/owner/receiveflow-migrate@sha256:${"b".repeat(64)}`;
  const cases: [string, ReturnType<typeof report>, RegExp][] = [
    ["another digest", pushedReport({ RepoDigests: [other] }), /repository digests \[".*sha256:b{64}"\] are not exactly \[".*sha256:a{64}"\]/],
    ["no RepoDigests", pushedReport({}), /repository digests null are not exactly/],
    ["an extra digest", pushedReport({ RepoDigests: [PUSHED, other] }), /are not exactly/],
    ["another repository, same digest", pushedReport({ RepoDigests: [PUSHED.replace("owner/", "else/")] }), /are not exactly/],
    ["the right digest but another scanned name", { ...pushedReport({ RepoDigests: [PUSHED] }), ArtifactName: other }, /scans .*sha256:b{64}, not .*sha256:a{64}/],
  ];
  for (const [name, content, message] of cases) {
    const { status, out } = run(content, { identity: published });
    assert.equal(status, 1, name);
    assert.match(out, message, name);
  }
});

test("the expected identity itself must be complete and well-formed", () => {
  const cases: [string, string[], RegExp][] = [
    ["neither digest", ["--image", IMAGE], /give exactly one of --image-id and --repo-digest/],
    ["both digests", ["--image", PUSHED, "--image-id", IMAGE_ID, "--repo-digest", PUSHED], /give exactly one/],
    ["an empty image ID (step output missing)", ["--image", IMAGE, "--image-id", ""], /--image-id is not sha256:<64 hex>/],
    ["a short image ID", ["--image", IMAGE, "--image-id", "sha256:1234"], /--image-id is not sha256:<64 hex>/],
    ["a repo digest without a digest", ["--image", "ghcr.io/owner/receiveflow-migrate:sha-1", "--repo-digest", "ghcr.io/owner/receiveflow-migrate:sha-1"], /--repo-digest is not <name>@sha256:<64 hex>/],
    ["a repo digest other than the scanned reference", ["--image", PUSHED, "--repo-digest", PUSHED.replace("a".repeat(64), "b".repeat(64))], /--repo-digest must be the scanned reference/],
    ["another image", ["--image", "receiveflow-api:ci", "--image-id", IMAGE_ID], /--image must name receiveflow-migrate/],
  ];
  for (const [name, identity, message] of cases) {
    const { status, out } = run(report([DEEPMERGE, EFFECT]), { identity });
    assert.equal(status, 1, name);
    assert.match(out, message, name);
  }
});

test("a policy that is malformed or lasts longer than 30 days is refused", () => {
  const base = approvedPolicy();
  const policies: [string, unknown, RegExp][] = [
    ["31 days", { ...base, expires: "2027-01-18" }, /expires must be 0 to 30 days after approved/],
    ["expiry before approval", { ...base, expires: "2026-12-17" }, /expires must be 0 to 30 days after approved/],
    ["an impossible date", { ...base, expires: "2027-02-30" }, /expires is not a date/],
    ["an unknown key", { ...base, ignoreAll: true }, /expected exactly the keys/],
    ["no exceptions", { ...base, exceptions: [] }, /non-empty list/],
    ["an exception matching by package only", { ...base, exceptions: [{ package: "effect" }] }, /each exception needs exactly id, package, version, severity/],
    ["an exception with an extra key", { ...base, exceptions: [{ ...base.exceptions[0], path: "*" }] }, /each exception needs exactly/],
    ["a MEDIUM exception", { ...base, exceptions: [{ ...base.exceptions[0], severity: "MEDIUM" }] }, /severity must be HIGH or CRITICAL/],
    ["an exception listed twice", { ...base, exceptions: [base.exceptions[0], base.exceptions[0]] }, /listed twice/],
  ];
  for (const [name, policy, message] of policies) {
    const { status, out } = run(report([DEEPMERGE, EFFECT]), { policy });
    assert.equal(status, 1, name);
    assert.match(out, message, name);
  }
});

test("bad arguments and dates are refused", () => {
  assert.equal(run(report([DEEPMERGE, EFFECT]), { args: [] }).status, 2);
  assert.equal(run(report([DEEPMERGE, EFFECT]), { args: ["--policy", POLICY, "--report", "x", "--today"] }).status, 2);
  assert.equal(run(report([DEEPMERGE, EFFECT]), { args: ["--policy", POLICY, "--report", "x", "--today", TODAY, "--skip", "1"] }).status, 2);
  assert.equal(run(report([DEEPMERGE, EFFECT]), { args: ["--policy", POLICY, "--report", "x", "--today", TODAY, "--image-id", IMAGE_ID] }).status, 2, "--image is required");
  const badDay = run(report([DEEPMERGE, EFFECT]), { today: "18/12/2026" });
  assert.equal(badDay.status, 1);
  assert.match(badDay.out, /--today is not a date/);
});

test("report text can't start a workflow command of its own", () => {
  const { status, out } = run(report([DEEPMERGE, EFFECT, vuln("CVE-2026-2", "evil\n::add-mask::x%", "1.0.0")]));
  assert.equal(status, 1);
  assert.doesNotMatch(out, /^::add-mask::/m);
  assert.match(out, /evil%0A::add-mask::x%25/);
});
