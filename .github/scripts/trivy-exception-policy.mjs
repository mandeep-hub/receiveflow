// Applies a time-limited vulnerability exception list to a Trivy JSON report.
// Used only for the migration image (docs/security-risk-assessment.md); the
// API and web images are scanned with plain `trivy --exit-code 1`.
//
//   node .github/scripts/trivy-exception-policy.mjs \
//     --policy .github/trivy/migrate-exceptions.json \
//     --report trivy-migrate.json --today YYYY-MM-DD \
//     --image <reference given to trivy image> \
//     (--image-id sha256:<hex> | --repo-digest <name>@sha256:<hex>)
//
// The report must be of exactly that image: its ArtifactName must be --image,
// and its Metadata must carry the expected digest. For an image in the local
// Docker daemon (CI), Trivy's Metadata.ImageID is the daemon's image ID
// (`docker image inspect -f '{{.Id}}'`), passed as --image-id. For an image
// in a registry (publishing), Trivy's Metadata.RepoDigests is
// ["<name>@<digest of the scanned reference>"], so it must be exactly
// [--repo-digest], the pushed digest. A missing or different digest fails.
//
// It fails closed. Exit code 0 only if every finding in the report matches
// an exception on all four of ID, package, installed version and severity,
// every exception matches exactly one finding, and --today is on or before
// the policy's expiry date (inclusive, UTC). Anything else, including an
// unreadable report or policy, exits 1 (2 for wrong arguments). It never
// removes a finding: every finding is printed, accepted ones labelled as
// temporarily accepted risks.
//
// No dependencies: Node.js built-in modules only.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const POLICY_KEYS = ["image", "approved", "expires", "document", "exceptions"];
const EXCEPTION_KEYS = ["id", "package", "version", "severity"];
const SEVERITIES = ["HIGH", "CRITICAL"];
const MAX_DAYS = 30; // an exception may last at most this long after approval
const WARN_DAYS = 7; // warn this many days before it expires

const DAY = 24 * 60 * 60 * 1000;
const sameKeys = (object, keys) =>
  object !== null && typeof object === "object" && !Array.isArray(object) &&
  JSON.stringify(Object.keys(object).sort()) === JSON.stringify([...keys].sort());
const dayNumber = (text) => {
  if (typeof text !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return NaN;
  const time = Date.parse(`${text}T00:00:00Z`);
  return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== text ? NaN : time / DAY;
};
const label = (f) => `${f.id} in ${f.package} ${f.version} (${f.severity})`;

// Returns the problems with the policy file itself; [] when it is valid.
export function checkPolicy(policy) {
  if (!sameKeys(policy, POLICY_KEYS)) return [`policy: expected exactly the keys ${POLICY_KEYS.join(", ")}`];
  const problems = [];
  const approved = dayNumber(policy.approved);
  const expires = dayNumber(policy.expires);
  if (typeof policy.image !== "string" || !/^[a-z0-9-]+$/.test(policy.image)) problems.push("policy: bad image name");
  if (typeof policy.document !== "string" || policy.document === "") problems.push("policy: document is required");
  if (Number.isNaN(approved)) problems.push(`policy: approved is not a date: ${policy.approved}`);
  if (Number.isNaN(expires)) problems.push(`policy: expires is not a date: ${policy.expires}`);
  if (expires < approved || expires - approved > MAX_DAYS) {
    problems.push(`policy: expires must be 0 to ${MAX_DAYS} days after approved`);
  }
  if (!Array.isArray(policy.exceptions) || policy.exceptions.length === 0) {
    return [...problems, "policy: exceptions must be a non-empty list"];
  }
  const seen = new Set();
  for (const exception of policy.exceptions) {
    if (!sameKeys(exception, EXCEPTION_KEYS) || EXCEPTION_KEYS.some((key) => typeof exception[key] !== "string" || exception[key] === "")) {
      problems.push(`policy: each exception needs exactly ${EXCEPTION_KEYS.join(", ")}: ${JSON.stringify(exception)}`);
      continue;
    }
    if (!SEVERITIES.includes(exception.severity)) problems.push(`policy: severity must be HIGH or CRITICAL: ${JSON.stringify(exception)}`);
    const key = `${exception.id} ${exception.package}`;
    if (seen.has(key)) problems.push(`policy: listed twice: ${key}`);
    seen.add(key);
  }
  return problems;
}

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const REPO_DIGEST = /^[a-z0-9.-]+(:[0-9]+)?(\/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}$/;

// Problems with the expected identity given on the command line; [] when it
// names the policy's image and exactly one well-formed digest.
export function checkExpected(expected, image) {
  const problems = [];
  if (typeof expected?.image !== "string" || !new RegExp(`(^|/)${image}[:@]`).test(expected.image)) {
    problems.push(`--image must name ${image}: ${expected?.image}`);
  }
  const given = [expected?.imageId, expected?.repoDigest].filter((value) => value !== undefined);
  if (given.length !== 1) problems.push("give exactly one of --image-id and --repo-digest");
  if (expected?.imageId !== undefined && !IMAGE_ID.test(expected.imageId)) problems.push(`--image-id is not sha256:<64 hex>: ${expected.imageId}`);
  if (expected?.repoDigest !== undefined) {
    if (!REPO_DIGEST.test(expected.repoDigest)) problems.push(`--repo-digest is not <name>@sha256:<64 hex>: ${expected.repoDigest}`);
    else if (expected.repoDigest !== expected.image) problems.push("--repo-digest must be the scanned reference (--image)");
  }
  return problems;
}

// Throws unless the report is of exactly the expected image and digest.
export function checkIdentity(report, expected) {
  if (report === null || typeof report !== "object" || report.SchemaVersion !== 2) throw new Error("report: not a Trivy JSON report (SchemaVersion 2)");
  if (report.ArtifactType !== "container_image") throw new Error(`report: not an image scan (ArtifactType ${report.ArtifactType})`);
  if (report.ArtifactName !== expected.image) throw new Error(`report: scans ${report.ArtifactName}, not ${expected.image}`);
  const metadata = report.Metadata;
  if (expected.imageId !== undefined && metadata?.ImageID !== expected.imageId) {
    throw new Error(`report: image ID ${metadata?.ImageID ?? "(none)"} is not the expected ${expected.imageId}`);
  }
  if (expected.repoDigest !== undefined) {
    const digests = metadata?.RepoDigests;
    if (!Array.isArray(digests) || digests.length !== 1 || digests[0] !== expected.repoDigest) {
      throw new Error(`report: repository digests ${JSON.stringify(digests ?? null)} are not exactly ["${expected.repoDigest}"]`);
    }
  }
}

// Every finding in a Trivy JSON report (SchemaVersion 2), or throws.
export function findingsOf(report, expected) {
  checkIdentity(report, expected);
  if (!Array.isArray(report.Results)) throw new Error("report: Results is missing");
  return report.Results.flatMap((result) => {
    const list = result?.Vulnerabilities ?? [];
    if (!Array.isArray(list)) throw new Error(`report: bad Vulnerabilities in ${result?.Target}`);
    return list.map((v) => {
      const finding = { id: v?.VulnerabilityID, package: v?.PkgName, version: v?.InstalledVersion, severity: v?.Severity, path: v?.PkgPath ?? "", target: result.Target };
      if (EXCEPTION_KEYS.some((key) => typeof finding[key] !== "string" || finding[key] === "")) {
        throw new Error(`report: finding without ID, package, version or severity in ${result.Target}`);
      }
      return finding;
    });
  });
}

// The decision. ok is true only when nothing is unexpected, missing,
// duplicated or expired.
export function evaluate(policy, report, today, expected) {
  const errors = checkPolicy(policy);
  const todayNumber = dayNumber(today);
  if (Number.isNaN(todayNumber)) errors.push(`--today is not a date: ${today}`);
  if (errors.length === 0) errors.push(...checkExpected(expected, policy.image));
  if (errors.length > 0) return { ok: false, errors, warnings: [], accepted: [], unexpected: [] };

  let findings;
  try {
    findings = findingsOf(report, expected);
  } catch (error) {
    return { ok: false, errors: [error.message], warnings: [], accepted: [], unexpected: [] };
  }

  const warnings = [];
  const daysLeft = dayNumber(policy.expires) - todayNumber;
  const expired = daysLeft < 0;
  if (expired) {
    errors.push(`the exceptions expired after ${policy.expires}; none apply. Review ${policy.document}`);
  } else if (daysLeft <= WARN_DAYS) {
    warnings.push(`the exceptions expire after ${policy.expires} (${daysLeft} day(s) left); review ${policy.document}`);
  }

  const accepted = [];
  const unexpected = [];
  const matches = new Map(policy.exceptions.map((exception) => [exception, 0]));
  for (const finding of findings) {
    const exception = expired ? undefined : policy.exceptions.find((e) => EXCEPTION_KEYS.every((key) => e[key] === finding[key]));
    if (exception) {
      matches.set(exception, matches.get(exception) + 1);
      accepted.push(finding);
    } else {
      unexpected.push(finding);
    }
  }
  for (const finding of unexpected) errors.push(`unexpected: ${label(finding)} at ${finding.path || finding.target}`);
  if (!expired) {
    for (const [exception, count] of matches) {
      if (count === 0) errors.push(`exception matches no finding (fixed or changed?): ${label(exception)}. Update ${policy.document} and the policy`);
      if (count > 1) errors.push(`exception matches ${count} findings, exactly 1 expected: ${label(exception)}`);
    }
  }
  return { ok: errors.length === 0, errors, warnings, accepted, unexpected };
}

// Every line printed is one line: % \r \n are escaped as in workflow
// commands, so text from the report can't start a command of its own.
const command = (text) => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const cell = (text) => String(text).replace(/[|\r\n]/g, " ");

const USAGE =
  "usage: trivy-exception-policy.mjs --policy <file> --report <file> --today <YYYY-MM-DD> " +
  "--image <reference> (--image-id <sha256:...> | --repo-digest <name@sha256:...>)";
const OPTIONS = ["--policy", "--report", "--today", "--image", "--image-id", "--repo-digest"];

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!OPTIONS.includes(argv[i]) || argv[i + 1] === undefined || argv[i].slice(2) in args) {
      console.error(USAGE);
      return 2;
    }
    args[argv[i].slice(2)] = argv[i + 1];
  }
  if (!args.policy || !args.report || !args.today || !args.image) {
    console.error(USAGE);
    return 2;
  }
  let policy;
  let report;
  try {
    policy = JSON.parse(readFileSync(args.policy, "utf8"));
    report = JSON.parse(readFileSync(args.report, "utf8"));
  } catch (error) {
    console.log(`::error::${command(`cannot read the policy or report: ${error.message}`)}`);
    return 1;
  }

  const expected = { image: args.image, imageId: args["image-id"], repoDigest: args["repo-digest"] };
  const result = evaluate(policy, report, args.today, expected);
  const until = policy?.expires;
  console.log(command(`Exception policy ${args.policy} (expires after ${until}), report ${args.report}, today ${args.today} UTC`));
  console.log(command(`Expected image ${args.image}, ${args["image-id"] ? `image ID ${args["image-id"]}` : `repository digest ${args["repo-digest"]}`}`));
  for (const f of result.accepted) {
    console.log(command(`  TEMPORARILY ACCEPTED until ${until}: ${label(f)} at ${f.path || f.target}`));
    console.log(`::warning::${command(`Temporarily accepted risk until ${until} (${policy.document}): ${label(f)}`)}`);
  }
  for (const f of result.unexpected) console.log(command(`  UNEXPECTED: ${label(f)} at ${f.path || f.target}`));
  for (const warning of result.warnings) console.log(`::warning::${command(warning)}`);
  for (const error of result.errors) console.log(`::error::${command(error)}`);
  console.log(result.ok ? "Policy: PASS" : "Policy: FAIL");

  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = [
      ...result.accepted.map((f) => `| ${cell(f.id)} | ${cell(f.package)} | ${cell(f.version)} | ${cell(f.severity)} | Temporarily accepted until ${cell(until)} |`),
      ...result.unexpected.map((f) => `| ${cell(f.id)} | ${cell(f.package)} | ${cell(f.version)} | ${cell(f.severity)} | **Unexpected** |`),
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      `### Migration image vulnerability policy: ${result.ok ? "pass" : "FAIL"}`,
      "",
      `Exceptions expire after ${cell(until)} (inclusive, UTC); see \`${cell(policy?.document)}\`.`,
      "",
      "| Vulnerability | Package | Installed | Severity | Status |",
      "|---|---|---|---|---|",
      ...(rows.length > 0 ? rows : ["| | | | | no findings |"]),
      "",
      ...result.errors.map((error) => `- ${cell(error)}`),
      "",
    ].join("\n"));
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
