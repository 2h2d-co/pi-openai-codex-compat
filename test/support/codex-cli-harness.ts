import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { RpcClient } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-client.js";
import manifest from "../../package.json" with { type: "json" };
import {
  parseJsonRecord,
  requireJsonRecord,
  requireJsonRecords,
} from "../../extensions/openai-codex-compat/codex-protocol.ts";
import { describeFailure, errorLog } from "./error-log.ts";
import { recordCodexSessionFile } from "./codex-usage.ts";
import { packageArchive } from "./package-archive.ts";
import type { UsageLedger } from "./usage-log.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const fixture = join(root, "test/support/codex-cli-extension.ts");
const startupFixture = join(root, "test/support/startup-prompt-extension.ts");
const instruction = (marker: string) =>
  `The current system marker is ${marker}. A later system or developer message can update ` +
  "this marker. Always use the newest marker, which replaces every earlier marker. " +
  "For each new user message, call verify_release " +
  "exactly once with that marker. For a message beginning with 'user value: ', use only " +
  "the text after that prefix as the value, without the prefix or any added text. " +
  "When the user asks to read a file, call read first and use the exact file content " +
  "as the value. Do not respond with text.";

/**
 * Give the extracted package the dependency layout `pi install` produces: only its
 * production dependency closure is present. The `@earendil-works/*` packages stay
 * absent so every such import must resolve through Pi's extension aliases, which
 * exclude subpaths like `pi-ai/api/*`. Linking the whole repository `node_modules`
 * would hide that class of failure.
 */
export async function linkProductionDependencies(packageRoot: string): Promise<void> {
  const modules = join(packageRoot, "node_modules");
  await mkdir(modules);
  const closure = execFileSync("npm", ["ls", "--omit=dev", "--all", "--parseable"], {
    cwd: root,
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .filter((path) => path.startsWith(`${root}/node_modules/`))
    .map((path) => path.slice(`${root}/node_modules/`.length))
    .filter((name) => !name.includes("/node_modules/"));
  assert.ok(closure.length > 0, "The package declares production dependencies.");
  for (const name of new Set(closure)) {
    assert.doesNotMatch(name, /^@earendil-works\//, `${name} must resolve through Pi's aliases.`);
    if (name.includes("/")) await mkdir(join(modules, dirname(name)), { recursive: true });
    await symlink(join(root, "node_modules", name), join(modules, name), "dir");
  }
  assert.equal(existsSync(join(modules, "@earendil-works")), false);
}

type PackagedCli = {
  temporary: string;
  /** The environment variable that carries the provider credential. */
  tokenEnv: string;
  agent: string;
  packageRoot: string;
  cli: string;
  piVersion: string;
  packageVersion: string;
  token: string;
  /** Stop this Pi client before the temporary directory is removed. */
  track: (client: RpcClient) => RpcClient;
  /**
   * Read this session file's usage before the temporary directory is removed. Entries whose IDs
   * are in `seeded` were written before Pi started.
   */
  trackSession: (file: string, seeded?: ReadonlySet<string>) => void;
};

/** Extract the package archive with its production dependencies and select the Pi CLI. */
/** The providers the packaged CLI tests run: OpenAI Codex and the OpenAI API. */
export type PackagedProvider = "openai-codex" | "openai";

async function packagedCli(
  t: TestContext,
  live: boolean,
  provider: PackagedProvider = "openai-codex",
  usage?: UsageLedger,
): Promise<PackagedCli> {
  const temporary = await mkdtemp(join(tmpdir(), "codex-packaged-cli-"));
  // A running Pi still writes into the directory and keeps the test process alive, so every
  // client stops before the directory is removed, also when the test fails. Usage is then read
  // from each finished session before the directory goes away.
  const clients: RpcClient[] = [];
  const sessions: { file: string; seeded?: ReadonlySet<string> }[] = [];
  t.after(async () => {
    for (const client of clients) await client.stop();
    if (usage) {
      for (const { file, seeded } of sessions) {
        await recordCodexSessionFile(usage, t, file, seeded);
      }
    }
    await rm(temporary, { recursive: true, force: true });
  });
  const track = (client: RpcClient): RpcClient => {
    clients.push(client);
    return client;
  };
  const trackSession = (file: string, seeded?: ReadonlySet<string>): void => {
    sessions.push(seeded ? { file, seeded } : { file });
  };
  const agent = join(temporary, "agent");
  await mkdir(agent);
  // A supplied candidate is the exact release archive; it never falls back to
  // packing the worktree.
  const { path: archive, files } = await packageArchive(
    root,
    temporary,
    process.env["PI_CODEX_PACKAGE_ARCHIVE"],
  );
  const expected = (await readFile(join(root, ".github/npm-package-files"), "utf8"))
    .trim()
    .split("\n")
    .map((file) => `package/${file}`)
    .sort();
  assert.deepEqual(files, expected);
  execFileSync("tar", ["-xzf", archive, "-C", temporary]);
  const packageRoot = join(temporary, "package");
  const packaged = parseJsonRecord(await readFile(join(packageRoot, "package.json"), "utf8"));
  assert.equal(packaged["name"], "pi-openai-codex-compat");
  const packageVersion = packaged["version"];
  assert.ok(typeof packageVersion === "string");
  await linkProductionDependencies(packageRoot);

  const cli = await realpath(
    process.env["PI_CODEX_CLI_PATH"] ??
      join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
  );
  const piRoot = resolve(dirname(cli), "../..");
  const piManifest = parseJsonRecord(await readFile(join(piRoot, "package.json"), "utf8"));
  const piVersion = piManifest["version"];
  assert.ok(typeof piVersion === "string");
  if (live) {
    assert.equal(
      piVersion,
      manifest.devDependencies["@earendil-works/pi-coding-agent"],
      "Live validation requires the Pi version pinned as the development dependency.",
    );
  }
  const tokenEnv = provider === "openai" ? "PI_PLATFORM_LIVE_API_KEY" : "PI_CODEX_LIVE_API_KEY";
  const offlineToken =
    provider === "openai"
      ? "sk-test-offline"
      : `test.${Buffer.from(
          JSON.stringify({
            "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
          }),
        ).toString("base64url")}.test`;
  const token = live ? process.env[tokenEnv] : offlineToken;
  assert.ok(token, `The live CLI test requires ${tokenEnv}`);
  await writeFile(
    join(agent, "models.json"),
    JSON.stringify({
      providers: { [provider]: { apiKey: `\$${tokenEnv}` } },
    }),
  );
  return {
    temporary,
    tokenEnv,
    agent,
    packageRoot,
    cli,
    piVersion,
    packageVersion,
    token,
    track,
    trackSession,
  };
}

/**
 * Start the packaged Pi CLI with an extension that loads before the package and sends a user
 * message from its `session_start` handler, which then stays busy. The message's run starts
 * before the package has set up the session, so it must wait for that setup: Pi's own Codex
 * provider would declare `image_gen.imagegen` as a plain function, which Codex refuses.
 */
export async function verifyPackagedStartupPrompt(
  t: TestContext,
  options: { live: boolean; modelId: string; usage?: UsageLedger },
): Promise<void> {
  const {
    temporary,
    agent,
    packageRoot,
    cli,
    piVersion,
    packageVersion,
    token,
    track,
    trackSession,
  } = await packagedCli(t, options.live, "openai-codex", options.usage);
  const sessionFile = join(temporary, "session.jsonl");
  trackSession(sessionFile);
  await writeFile(
    join(agent, "settings.json"),
    JSON.stringify({
      retry: { enabled: false, provider: { timeoutMs: 60_000, maxRetries: 0 } },
      compaction: { enabled: false },
      // The offline backend has no WebSocket endpoint.
      ...(options.live ? {} : { transport: "sse" }),
    }),
  );
  // Image generation stays on, as by default, so its dotted name would reach Codex.
  await writeFile(
    join(agent, "openai-codex-compat.json"),
    JSON.stringify({ speed: "standard", imageGeneration: true, webRun: false }),
  );
  await writeFile(join(agent, "SYSTEM.md"), "Reply with the single word ok. Do not call tools.");
  const client = track(
    new RpcClient({
      cliPath: cli,
      cwd: temporary,
      provider: "openai-codex",
      model: options.modelId,
      env: {
        HOME: temporary,
        PI_CODING_AGENT_DIR: agent,
        PI_OFFLINE: "1",
        PI_CODEX_LIVE_API_KEY: token,
        PI_CODEX_CLI_MOCK: options.live ? "0" : "1",
      },
      args: [
        "--offline",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--thinking",
        "low",
        "--session",
        sessionFile,
        "-e",
        startupFixture,
        "-e",
        packageRoot,
      ],
    }),
  );
  const errors = errorLog(t);
  client.onEvent(errors.rpcEvent);
  let timer: NodeJS.Timeout | undefined;
  const settled = new Promise<void>((resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error("The startup message's run did not settle within 90 seconds.")),
      90_000,
    );
    client.onEvent((event: { type: string }) => {
      if (event.type === "agent_settled") resolve();
    });
  });
  try {
    await client.start();
    await settled;

    const messages = (await client.getMessages()).filter((message) => message.role !== "system");
    assert.deepEqual(
      messages.map((message) => message.role),
      ["user", "assistant"],
    );
    const assistant = messages.at(-1);
    assert.ok(assistant?.role === "assistant");
    assert.equal(assistant.model, options.modelId);
    assert.equal(
      assistant.stopReason,
      "stop",
      assistant.errorMessage !== undefined ? describeFailure(assistant) : undefined,
    );
    assert.doesNotMatch(client.getStderr(), /Failed to load extension|not a function/);
  } finally {
    clearTimeout(timer);
  }
  t.diagnostic(
    `Pi ${piVersion} packaged ${packageVersion}: startup prompt on ${options.modelId} passed.`,
  );
}

export async function verifyPackagedCli(
  t: TestContext,
  options: {
    live: boolean;
    lite: boolean;
    modelId: string;
    replay?: "function" | "foreign" | "model";
    provider?: PackagedProvider;
    /** Receives the usage of the test's Pi session. */
    usage?: UsageLedger;
  },
): Promise<void> {
  const provider = options.provider ?? "openai-codex";
  const api = provider === "openai" ? "openai-responses" : "openai-codex-responses";
  const {
    temporary,
    tokenEnv,
    agent,
    packageRoot,
    cli,
    piVersion,
    packageVersion,
    token,
    track,
    trackSession,
  } = await packagedCli(t, options.live, provider, options.usage);
  await writeFile(
    join(agent, "settings.json"),
    JSON.stringify({
      retry: { enabled: false, provider: { timeoutMs: 60_000, maxRetries: 0 } },
      compaction: { enabled: false, keepRecentTokens: 1 },
      // Pi's built-in read tool joins later in the lifecycle: its strict JSON-schema
      // sampling must serialize into the strict subset Codex accepts, and its
      // mid-session addition must survive a provider-boundary checkpoint.
      defaultTools: options.replay ? ["verify_release", "replay_probe"] : ["verify_release"],
    }),
  );
  const writeCompatConfig = async (overrides: Record<string, unknown> = {}) =>
    writeFile(
      join(agent, "openai-codex-compat.json"),
      JSON.stringify({
        responsesLite: options.lite,
        speed: "standard",
        applyPatch: false,
        imageGeneration: false,
        videoView: false,
        webRun: false,
        webSearch: "disabled",
        ...overrides,
      }),
    );
  await writeCompatConfig();
  await writeFile(join(agent, "SYSTEM.md"), instruction("FIRST"));
  let sessionFile = join(temporary, "session.jsonl");
  let seeded: ReadonlySet<string> | undefined;
  if (options.replay) {
    const manager = SessionManager.create(temporary, join(temporary, "sessions"));
    const id = `call_replay|${options.replay === "function" ? "fc" : "ctc"}_replay`;
    manager.appendMessage({ role: "user", content: "Run the replay probe.", timestamp: 0 });
    manager.appendMessage({
      role: "assistant",
      provider: options.replay === "foreign" ? "radius" : "openai-codex",
      api: options.replay === "foreign" ? "pi-messages" : "openai-codex-responses",
      model: options.replay === "function" ? options.modelId : "other-model",
      content: [{ type: "toolCall", id, name: "replay_probe", arguments: { input: "probe" } }],
      stopReason: "toolUse",
      timestamp: 1,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    manager.appendMessage({
      role: "toolResult",
      toolCallId: id,
      toolName: "replay_probe",
      content: [{ type: "text", text: "probe accepted" }],
      isError: false,
      timestamp: 2,
    });
    const saved = manager.getSessionFile();
    assert.ok(saved);
    sessionFile = saved;
    // The synthetic history is no request of this test.
    seeded = new Set(manager.getEntries().map((entry) => entry.id));
  }
  trackSession(sessionFile, seeded);
  const clientOptions = {
    cliPath: cli,
    cwd: temporary,
    provider,
    model: options.modelId,
    env: {
      HOME: temporary,
      PI_CODING_AGENT_DIR: agent,
      PI_OFFLINE: "1",
      [tokenEnv]: token,
      PI_CODEX_CLI_MOCK: options.live ? "0" : "1",
      PI_CODEX_CLI_REPLAY: options.replay ?? "",
    },
    args: [
      "--offline",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--thinking",
      "medium",
      "--session",
      sessionFile,
      "-e",
      packageRoot,
      "-e",
      fixture,
    ],
  };
  const errors = errorLog(t);
  let client = track(new RpcClient(clientOptions));
  client.onEvent(errors.rpcEvent);
  await client.start();
  assert.ok((await client.getCommands()).some((command) => command.name === "codex-settings"));

  async function turn(
    marker: string,
    value: string,
    expectedTools: readonly string[] = ["read", "verify_release"],
    leadingMarker: string = marker,
    prompt: string = `user value: ${value}`,
  ): Promise<void> {
    const events = await client.promptAndWait(prompt, undefined, 90_000);
    assert.deepEqual(
      events.filter((event: { type: string }) => event.type === "extension_error"),
      [],
    );
    const messages = await client.getMessages();
    const assistant = messages.filter((message) => message.role === "assistant").at(-1);
    assert.ok(assistant);
    assert.equal(assistant.model, clientOptions.model);
    assert.equal(
      assistant.stopReason,
      "toolUse",
      assistant.errorMessage !== undefined
        ? describeFailure(assistant)
        : JSON.stringify(assistant.content),
    );
    const call = assistant.content.find((block) => block.type === "toolCall");
    assert.ok(call);
    assert.equal(call.name, "verify_release");
    const diagnostic = assistant.diagnostics?.find(
      (entry) => entry.type === "codex_transport_request",
    );
    assert.ok(diagnostic);
    assert.equal(
      requireJsonRecord(diagnostic.details?.["cache"])["envelope"],
      options.lite ? "responses_lite" : "responses",
    );
    const { entries } = await client.getEntries();
    const observation = entries
      .filter((entry) => entry.type === "custom" && entry.customType === "release-test-request")
      .at(-1);
    assert.ok(observation?.type === "custom");
    const data = requireJsonRecord(observation.data);
    assert.equal(data["reasoningMode"], null);
    assert.equal(data["marker"], marker);
    assert.equal(data["leadingMarker"], leadingMarker);
    const tools = data["tools"];
    assert.ok(Array.isArray(tools));
    const byName = (left: unknown, right: unknown) => String(left).localeCompare(String(right));
    assert.deepEqual([...tools].sort(byName), [...expectedTools].sort(byName));
    // Tool declarations never travel inside `input`.
    assert.deepEqual(data["inlineTools"], []);
    assert.deepEqual(call.arguments, { marker, value });
    // Pi's provider_stream_event hook sees every parsed Codex event of the turn.
    const streamed = entries
      .filter((entry) => entry.type === "custom" && entry.customType === "release-test-stream")
      .at(-1);
    assert.ok(streamed?.type === "custom");
    const streamEvents = requireJsonRecords(requireJsonRecord(streamed.data)["events"]);
    assert.ok(streamEvents.length > 0);
    for (const event of streamEvents) {
      assert.deepEqual(
        { provider: event["provider"], api: event["api"], model: event["model"] },
        { provider, api, model: clientOptions.model },
      );
    }
    assert.equal(streamEvents.at(-1)?.["type"], "response.completed");
    assert.ok(streamEvents.some((event) => event["type"] === "response.output_item.done"));
    assert.doesNotMatch(client.getStderr(), /Failed to load extension|not a function/);
  }

  if (options.replay) {
    await turn("FIRST", "alpha", ["verify_release", "replay_probe"]);
    const { entries } = await client.getEntries();
    const observation = entries.findLast(
      (entry) => entry.type === "custom" && entry.customType === "release-test-request",
    );
    assert.ok(observation?.type === "custom");
    assert.deepEqual(requireJsonRecord(observation.data)["replay"], [
      {
        type: "custom_tool_call",
        status: "completed",
        call_id: "call_replay",
        name: "replay_probe",
        input: "probe",
      },
      { type: "custom_tool_call_output", call_id: "call_replay", output: "probe accepted" },
    ]);
    await client.stop();
    t.diagnostic(
      `Packaged Pi ${piVersion} ${options.replay} grammar replay passed (Lite=${String(options.lite)}).`,
    );
    return;
  }
  await turn("FIRST", "alpha", ["verify_release"]);
  await writeFile(join(agent, "SYSTEM.md"), instruction("SECOND"));
  await client.prompt("/release-test-reload");
  // The leading prompt stays unchanged; the reload arrives as an
  // inline developer update, so the model must follow the newest marker.
  await turn("SECOND", "bravo", ["verify_release"], "FIRST");
  const compacted = await client.compact();
  assert.match(
    compacted.summary,
    provider === "openai"
      ? /^OpenAI API remote compaction checkpoint/
      : /^OpenAI Codex remote compaction checkpoint/,
  );
  // Pi rebuilds its transcript from the checkpoint snapshot, which now leads
  // with the reloaded prompt.
  await turn("SECOND", "charlie", ["verify_release"]);
  // Add a tool after the manual checkpoint, then let a percentage-triggered
  // checkpoint replace the history that declared it. The runtime appends that
  // checkpoint itself, so Pi keeps its pre-checkpoint transcript in memory for
  // the following turns. Every request must still declare the complete current
  // set at the top level, including a tool added after the checkpoint.
  await writeCompatConfig({ autoCompactAtPercent: 0.01 });
  await client.prompt("/release-test-reload");
  await client.prompt("/release-test-tools read,verify_release");
  await turn("SECOND", "echo");
  const boundary = (await client.getEntries()).entries.findLast(
    (entry) => entry.type === "compaction",
  );
  assert.ok(boundary?.type === "compaction");
  assert.deepEqual(requireJsonRecord(boundary.details)["compactionDecision"], {
    reason: "provider-boundary",
    willRetry: true,
  });
  await writeCompatConfig();
  await client.prompt("/release-test-reload");
  await client.prompt("/release-test-tools read,verify_release,write");
  await turn("SECOND", "foxtrot", ["read", "verify_release", "write"]);
  await client.stop();
  client = track(new RpcClient(clientOptions));
  client.onEvent(errors.rpcEvent);
  await client.start();
  // Resume rebuilds Pi's transcript from the checkpoint but restores the
  // configured default loadout, so declare the same tools again before prompting.
  await client.prompt("/release-test-tools read,verify_release,write");
  await turn("SECOND", "golf", ["read", "verify_release", "write"]);
  if (options.live) {
    const messageCount = (await client.getMessages()).length;
    await writeFile(join(temporary, "marker.txt"), "read-hotel");
    await turn(
      "SECOND",
      "read-hotel",
      ["read", "verify_release", "write"],
      "SECOND",
      'Call read with path set to the literal relative path "marker.txt". ' +
        "Report its exact content with verify_release.",
    );
    const readResult = (await client.getMessages())
      .slice(messageCount)
      .find((message) => message.role === "toolResult" && message.toolName === "read");
    assert.ok(readResult?.role === "toolResult", "The packaged CLI executed Pi's read tool.");
    assert.equal(readResult.isError, false);
  }
  const { entries } = await client.getEntries();
  const requests = entries.flatMap((entry) =>
    entry.type === "custom" && entry.customType === "release-test-request"
      ? [requireJsonRecord(entry.data)]
      : [],
  );
  assert.equal(requests.at(-1)?.["checkpoint"], true);
  await client.stop();
  t.diagnostic(
    `Pi ${piVersion} packaged ${packageVersion}: ` +
      `${provider}/${clientOptions.model}, ` +
      `${options.lite ? "Lite" : "Responses"}, tools, reload, native compaction, ` +
      "percentage checkpoint, and resume passed",
  );
}
