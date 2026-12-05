import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Runs the release-gating live tests through the repository's Pi dependency: the OpenAI Codex
// route with the Codex login and the OpenAI API route with the OpenAI API key, both stored in
// Pi. Pass `codex` or `platform` to run one route. Pi finds its own package directory, so an
// inherited PI_PACKAGE_DIR is removed rather than replaced.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pi = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const env: NodeJS.ProcessEnv = { ...process.env };
delete env["PI_PACKAGE_DIR"];

const ROUTES = ["codex", "platform"] as const;
type Route = (typeof ROUTES)[number];
const requested = process.argv.slice(2);
for (const route of requested) {
  if (!ROUTES.some((known) => known === route)) {
    throw new Error(`Unknown live test route ${route}. Use ${ROUTES.join(" or ")}.`);
  }
}
const runs = (route: Route) => requested.length === 0 || requested.includes(route);

function runTests(files: string[], testEnv: NodeJS.ProcessEnv): void {
  const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...files], {
    cwd: root,
    env: testEnv,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

/** Print a stored credential: the Codex OAuth bearer token or the OpenAI API key. */
function credential(command: "print-bearer-token" | "print-api-key", provider: string): string {
  return execFileSync(
    process.execPath,
    [pi, "auth", command, "--provider", provider, "--model", "gpt-6.2-sol"],
    { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  ).trim();
}

// The packaged terminal tests run offline first, so a rendering failure stops the gate before
// any billed request.
runTests(["test/settings-cli.test.ts", "test/command-render-cli.test.ts"], env);
const liveEnv: NodeJS.ProcessEnv = { ...env };
const files = ["test/codex-cli.live.test.ts"];
if (runs("codex")) {
  liveEnv["PI_CODEX_LIVE_TEST"] = "1";
  liveEnv["PI_CODEX_LIVE_API_KEY"] = credential("print-bearer-token", "openai-codex");
  files.unshift("test/codex-host.live.test.ts");
  files.push("test/command-render-cli.test.ts");
}
if (runs("platform")) {
  liveEnv["PI_PLATFORM_LIVE_TEST"] = "1";
  liveEnv["PI_PLATFORM_LIVE_API_KEY"] = credential("print-api-key", "openai");
  files.unshift("test/platform-host.live.test.ts");
}
runTests(files, liveEnv);
