import { isString } from "../extensions/openai-codex-compat/value-contracts.ts";
import { isObject, parseJsonRecord } from "../extensions/openai-codex-compat/codex-protocol.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertChangelogSection } from "./release-notes.ts";
import type { Static } from "typebox";
import { Value } from "typebox/value";

const PACK_FILE_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string" },
    mode: { type: "integer" },
  },
  required: ["path", "mode"],
} as const;

const PACK_RESULT_SCHEMA = {
  type: "object",
  properties: {
    filename: { type: "string" },
    files: {
      type: "array",
      items: PACK_FILE_SCHEMA,
    },
    name: { type: "string" },
    version: { type: "string" },
  },
  required: ["filename", "files", "name", "version"],
} as const;

type PackResult = Static<typeof PACK_RESULT_SCHEMA>;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageName = "pi-openai-codex-compat";
const packageDirectory = ".";
const packWorkspace: string | undefined = undefined;
const versionWorkspaces: string[] = [];
const releaseMetadataFiles: string[] = ["package-lock.json", "package.json"];
const buildScripts: string[] = [];
const executablePackageFiles: string[] = [];
const forbiddenInstallScripts = ["preinstall", "install", "postinstall"];
const configuredNpmExecPath = process.env["npm_execpath"];

if (!configuredNpmExecPath) {
  throw new Error("Run this release command through npm so npm_execpath is available.");
}
const npmExecPath = configuredNpmExecPath;

const version = process.argv[2];
if (!version || process.argv.length !== 3) {
  throw new Error("Usage: npm run release -- <version>");
}
if (!isSemver(version)) {
  throw new Error(`Invalid release version: ${version}`);
}

const expectedPackageFiles = await readExpectedPackageFiles();
const tag = `v${version}`;
await createRelease(version, tag);

async function createRelease(releaseVersion: string, releaseTag: string): Promise<void> {
  requireCleanMain();
  // The tag workflow publishes these notes as an immutable release; refuse to create a
  // release commit or tag when the changelog section is missing or empty.
  assertChangelogSection(await readFile(join(root, "CHANGELOG.md"), "utf8"), releaseVersion);
  git(["fetch", "--quiet", "--tags", "origin", "main"]);

  const head = gitOutput(["rev-parse", "HEAD"]);
  const originMain = gitOutput(["rev-parse", "origin/main"]);
  if (head !== originMain) {
    throw new Error(`HEAD ${head} does not match origin/main ${originMain}.`);
  }
  if (gitSucceeds(["rev-parse", "--verify", "--quiet", `refs/tags/${releaseTag}`])) {
    throw new Error(`Release tag ${releaseTag} already exists.`);
  }

  npm(["version", releaseVersion, "--no-git-tag-version", "--ignore-scripts"], root);
  for (const workspace of versionWorkspaces) {
    npm(
      [
        "version",
        releaseVersion,
        "--workspace",
        workspace,
        "--no-git-tag-version",
        "--ignore-scripts",
      ],
      root,
    );
  }
  git(["add", ...releaseMetadataFiles]);
  assertStagedReleaseFiles();

  const localDigest = await buildPackageFromIndex(releaseVersion, true);
  git([
    "commit",
    "-S",
    "-m",
    `release: ${releaseTag}`,
    "-m",
    `Npm-Artifact-SHA256: ${localDigest}`,
  ]);

  const releaseCommit = gitOutput(["rev-parse", "HEAD"]);
  verifyReleaseCommit(releaseCommit, releaseTag, localDigest);

  const committedDigest = await buildPackageFromIndex(releaseVersion);
  if (committedDigest !== localDigest) {
    throw new Error(
      `Release package is not reproducible: staged tree produced ${localDigest}, committed tree produced ${committedDigest}.`,
    );
  }

  git(["tag", releaseTag]);
  if (gitOutput(["cat-file", "-t", `refs/tags/${releaseTag}`]) !== "commit") {
    throw new Error(`Release tag ${releaseTag} is not lightweight.`);
  }
  if (gitOutput(["rev-parse", `refs/tags/${releaseTag}^{commit}`]) !== releaseCommit) {
    throw new Error(`Release tag ${releaseTag} does not point to ${releaseCommit}.`);
  }

  console.log(`Created signed release commit ${releaseCommit}.`);
  console.log(`Created lightweight tag ${releaseTag}.`);
  console.log(`Locally attested npm package SHA-256: ${localDigest}`);
  console.log(`Push with: git push --atomic origin main ${releaseTag}`);
}

function requireCleanMain(): void {
  if (gitOutput(["branch", "--show-current"]) !== "main") {
    throw new Error("Releases must be created from main.");
  }
  if (gitOutput(["status", "--porcelain"]) !== "") {
    throw new Error("Releases require a clean worktree and index.");
  }
}

function assertStagedReleaseFiles(): void {
  const files = gitOutput(["diff", "--cached", "--name-only"]).split("\n").filter(Boolean).sort();
  const expected = [...releaseMetadataFiles].sort();
  if (JSON.stringify(files) !== JSON.stringify(expected)) {
    throw new Error(`Release metadata changed unexpected files: ${files.join(", ")}`);
  }
}

async function buildPackageFromIndex(releaseVersion: string, verifyLive = false): Promise<string> {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "pi-openai-codex-compat-release-"));
  const source = join(temporaryRoot, "source");
  const output = join(temporaryRoot, "package");
  await mkdir(source);
  await mkdir(output);

  try {
    git(["checkout-index", "--all", "--force", `--prefix=${source}/`]);
    npm(["ci", "--ignore-scripts"], source);
    for (const buildScript of buildScripts) {
      npm(["run", buildScript], source);
    }

    const packArgs = [
      "pack",
      "--json",
      "--ignore-scripts",
      "--allow-directory=all",
      "--pack-destination",
      output,
    ];
    if (packWorkspace) {
      packArgs.push("--workspace", packWorkspace);
    }
    const result = parsePackResult(npmOutput(packArgs, source));
    await validatePackage(source, result, releaseVersion);

    const archive = join(output, result.filename);
    if (verifyLive) {
      npm(["run", "test:live"], root, { PI_CODEX_PACKAGE_ARCHIVE: archive });
    }
    const contents = await readFile(archive);
    return createHash("sha256").update(contents).digest("hex");
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

async function validatePackage(
  source: string,
  result: PackResult,
  releaseVersion: string,
): Promise<void> {
  if (result.name !== packageName || result.version !== releaseVersion) {
    throw new Error(`Unexpected package identity ${result.name}@${result.version}.`);
  }

  const actualFiles = result.files.map((file) => file.path).sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedPackageFiles)) {
    throw new Error(
      `Unexpected npm package files:\nexpected ${expectedPackageFiles.join(", ")}\nactual ${actualFiles.join(", ")}`,
    );
  }

  for (const executablePath of executablePackageFiles) {
    const executable = result.files.find((file) => file.path === executablePath);
    if (!executable || (executable.mode & 0o111) === 0) {
      throw new Error(`${executablePath} is not executable in the npm package.`);
    }
  }

  const manifestPath = join(source, packageDirectory, "package.json");
  const manifest = parseJsonRecord(await readFile(manifestPath, "utf8"));
  const scripts = isObject(manifest["scripts"]) ? manifest["scripts"] : {};
  const forbidden = forbiddenInstallScripts.filter((script) => isString(scripts[script]));
  if (forbidden.length > 0) {
    throw new Error(`Install lifecycle scripts are forbidden: ${forbidden.join(", ")}`);
  }

  const bundled = manifest["bundledDependencies"] ?? manifest["bundleDependencies"];
  if (bundled === true || (Array.isArray(bundled) && bundled.length > 0)) {
    throw new Error("Bundled npm dependencies are forbidden.");
  }
}

async function readExpectedPackageFiles(): Promise<string[]> {
  const manifestPath = join(root, ".github", "npm-package-files");
  const contents = await readFile(manifestPath, "utf8");
  const files = contents.split(/\r?\n/).filter(Boolean).sort();
  if (
    files.length === 0 ||
    files.some((file) => file.trim() !== file || file.startsWith("/") || file.includes("..")) ||
    new Set(files).size !== files.length
  ) {
    throw new Error(`${manifestPath} contains invalid package paths.`);
  }
  return files;
}

function parsePackResult(output: string): PackResult {
  const parsed: unknown = JSON.parse(output);
  // npm 12 keys the result by package name.
  const packages: unknown[] =
    typeof parsed === "object" && parsed !== null ? Object.values(parsed) : [];
  if (packages.length !== 1) {
    throw new Error("npm pack did not report exactly one package.");
  }
  const result = packages[0];
  if (!Value.Check(PACK_RESULT_SCHEMA, result)) {
    throw new Error("npm pack returned invalid package metadata.");
  }
  return result;
}

function verifyReleaseCommit(commit: string, releaseTag: string, digest: string): void {
  git([
    "-c",
    "gpg.format=ssh",
    "-c",
    `gpg.ssh.allowedSignersFile=${join(root, ".github", "release-signers")}`,
    "verify-commit",
    commit,
  ]);
  if (gitOutput(["log", "-1", "--pretty=%s", commit]) !== `release: ${releaseTag}`) {
    throw new Error("Release commit subject is invalid.");
  }
  const trailer = gitOutput([
    "log",
    "-1",
    "--format=%(trailers:key=Npm-Artifact-SHA256,valueonly)",
    commit,
  ]);
  if (trailer !== digest) {
    throw new Error(`Release commit artifact digest ${trailer} does not match ${digest}.`);
  }
}

function npm(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): void {
  run(process.execPath, [npmExecPath, ...args], cwd, false, env);
}

function npmOutput(args: string[], cwd: string): string {
  return run(process.execPath, [npmExecPath, ...args], cwd, true);
}

function git(args: string[]): void {
  run("git", args, root, false);
}

function gitOutput(args: string[]): string {
  return run("git", args, root, true);
}

function gitSucceeds(args: string[]): boolean {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: "ignore",
  });
  if (result.error) {
    throw result.error;
  }
  return result.status === 0;
}

function run(
  command: string,
  args: string[],
  cwd: string,
  capture: boolean,
  env: NodeJS.ProcessEnv = {},
): string {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status ?? "no status"}.`);
  }
  return capture ? result.stdout.trim() : "";
}

function isSemver(value: string): boolean {
  return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
    value,
  );
}
