import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";
import { InMemoryCredentialStore, type Credential } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  DefaultResourceLoader,
  type ExtensionAPI,
  type InlineExtension,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import codexCompat from "../extensions/index.ts";
import { CONFIG_FILE } from "../extensions/openai-codex-compat/config.ts";
import {
  isObject,
  requireJsonRecord,
  type JsonRecord,
} from "../extensions/openai-codex-compat/codex-protocol.ts";
import { SESSION_SETTINGS_TYPE } from "../extensions/openai-codex-compat/settings-pane.ts";
import { compactionEvents } from "./codex-provider/codex-provider-harness.ts";
import { catalogResponse, codexToken } from "./support/model-catalog.ts";

// Pi accepts a prompt while it still runs `session_start` handlers, one extension after another.
// These tests load an extension before this one whose `session_start` handler waits for the test,
// and start a run or compaction in that window.

const NAMESPACED_TOOL_NAMES = new Set(["web.run", "image_gen.imagegen"]);

type SentRequest = { body: JsonRecord; afterSetup: boolean };

type Hold = {
  /** The earlier extension's `session_start` handler is running. */
  started: Promise<void>;
  /** A run or a compaction reached the earlier extension's handler. */
  reached: Promise<void>;
  /** Let the earlier extension's `session_start` handler finish. */
  release: () => void;
};

/** An extension that holds `session_start`, and optionally sends a user message from it. */
function slowSessionStart(message?: string): { hold: Hold; extension: InlineExtension } {
  let started = (): void => {};
  let reached = (): void => {};
  let release = (): void => {};
  const finished = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hold: Hold = {
    started: new Promise((resolve) => {
      started = resolve;
    }),
    reached: new Promise((resolve) => {
      reached = resolve;
    }),
    release,
  };
  const factory = (pi: ExtensionAPI): void => {
    pi.on("before_agent_start", () => reached());
    pi.on("session_before_compact", () => reached());
    pi.on("session_start", async () => {
      if (message !== undefined) pi.sendUserMessage(message);
      started();
      await finished;
    });
  };
  return { hold, extension: { name: "slow-session-start", factory } };
}

function requestText(init: RequestInit | undefined): string {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (!(body instanceof Uint8Array)) throw new Error("The request body was not JSON text.");
  return new Headers(init?.headers).get("content-encoding") === "zstd"
    ? zstdDecompressSync(body).toString("utf8")
    : new TextDecoder().decode(body);
}

function sse(events: readonly JsonRecord[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function reply(inputTokens: number): Response {
  return sse([
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "message",
        id: "msg_ok",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "ok", annotations: [] }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_ok",
        status: "completed",
        usage: { input_tokens: inputTokens, output_tokens: 1, total_tokens: inputTokens + 1 },
      },
    },
  ]);
}

function inputItems(body: JsonRecord): JsonRecord[] {
  return Array.isArray(body.input) ? body.input.filter(isObject) : [];
}

function isCompaction(body: JsonRecord): boolean {
  return inputItems(body).some((item) => item.type === "compaction_trigger");
}

/** Every tool a request declares, at the top level or in `additional_tools` items. */
function declaredTools(body: JsonRecord): JsonRecord[] {
  const topLevel = Array.isArray(body.tools) ? body.tools.filter(isObject) : [];
  const additional = inputItems(body).flatMap((item) =>
    item.type === "additional_tools" && Array.isArray(item.tools)
      ? item.tools.filter(isObject)
      : [],
  );
  return [...topLevel, ...additional];
}

/** Assert that a request declares the configured Codex tools as Codex accepts them. */
function assertCodexToolDeclarations(body: JsonRecord): void {
  const tools = declaredTools(body);
  assert.deepEqual(
    tools.filter((tool) => typeof tool.name === "string" && NAMESPACED_TOOL_NAMES.has(tool.name)),
    [],
    "no namespaced tool is declared as a plain tool",
  );
  assert.ok(
    tools.some((tool) => tool.type === "namespace" && tool.name === "image_gen"),
    "image generation is declared as the image_gen namespace",
  );
  assert.equal(
    tools.some((tool) => tool.type === "namespace" && tool.name === "web"),
    false,
    "web.run stays off as configured",
  );
}

type Fixture = {
  cwd: string;
  agentDir: string;
  modelRuntime: ModelRuntime;
  requests: SentRequest[];
  /** Input tokens that each answered turn reports. */
  usage: { inputTokens: number };
  /** Whether this extension has run its `session_start` handlers. */
  setup: { done: boolean };
  extensionErrors: string[];
};

async function fixture(t: TestContext, config: JsonRecord): Promise<Fixture> {
  t.mock.method(globalThis, "WebSocket", function () {
    throw new Error("The offline startup tests must not open a WebSocket.");
  });
  const root = await mkdtemp(join(tmpdir(), "pi-codex-setup-gate-"));
  const cwd = join(root, "cwd");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, CONFIG_FILE),
    JSON.stringify({ webSearch: "disabled", ...config }),
  );
  const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  const previousFetch = globalThis.fetch;
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });

  const credentials = new InMemoryCredentialStore();
  await credentials.modify(
    "openai-codex",
    async () =>
      ({
        type: "oauth",
        access: codexToken("account-1"),
        refresh: "unused-refresh-token",
        expires: Date.now() + 60 * 60 * 1_000,
      }) satisfies Credential,
  );
  await credentials.modify(
    "anthropic",
    async () => ({ type: "api_key", key: "fixture-key" }) satisfies Credential,
  );
  const result: Fixture = {
    cwd,
    agentDir,
    modelRuntime: await ModelRuntime.create({
      credentials,
      modelsPath: null,
      allowModelNetwork: false,
    }),
    requests: [],
    usage: { inputTokens: 10 },
    setup: { done: false },
    extensionErrors: [],
  };
  globalThis.fetch = async (input, init) => {
    const catalog = catalogResponse(input);
    if (catalog) return catalog;
    const body = requireJsonRecord(JSON.parse(requestText(init)));
    result.requests.push({ body, afterSetup: result.setup.done });
    const url = new URL(input instanceof Request ? input.url : input);
    // Other providers are only checked for what they declare.
    if (!url.pathname.startsWith("/backend-api/codex/")) {
      return new Response("fixture", { status: 400 });
    }
    return isCompaction(body) ? sse(compactionEvents()) : reply(result.usage.inputTokens);
  };
  return result;
}

function settings(compaction: boolean): SettingsManager {
  return SettingsManager.inMemory({
    transport: "sse",
    retry: { enabled: false, provider: { timeoutMs: 30_000, maxRetries: 0 } },
    compaction: { enabled: compaction, reserveTokens: 16_384, keepRecentTokens: 1 },
  });
}

/** Extensions in load order: the held one, this one, and a marker that runs after this one. */
function extensions(context: Fixture, slow: InlineExtension | undefined): InlineExtension[] {
  return [
    ...(slow ? [slow] : []),
    { name: "pi-openai-codex-compat", factory: codexCompat },
    {
      name: "setup-marker",
      factory: (pi: ExtensionAPI) => {
        pi.on("session_start", () => {
          context.setup.done = true;
        });
      },
    },
  ];
}

async function openSession(
  context: Fixture,
  options: {
    provider: string;
    model: string;
    slow?: InlineExtension;
    compaction?: boolean;
    sessionManager?: SessionManager;
  },
): Promise<AgentSession> {
  const model = context.modelRuntime.getModel(options.provider, options.model);
  assert.ok(model, `Pi supplies ${options.provider}/${options.model}`);
  const settingsManager = settings(options.compaction ?? false);
  const resourceLoader = new DefaultResourceLoader({
    cwd: context.cwd,
    agentDir: context.agentDir,
    settingsManager,
    extensionFactories: extensions(context, options.slow),
    systemPromptOverride: () => "Reply with ok.",
    appendSystemPromptOverride: () => [],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd: context.cwd,
    agentDir: context.agentDir,
    modelRuntime: context.modelRuntime,
    settingsManager,
    sessionManager: options.sessionManager ?? SessionManager.inMemory(context.cwd),
    resourceLoader,
    model,
    noTools: "builtin",
  });
  return session;
}

function bind(context: Fixture, session: AgentSession): Promise<void> {
  return session.bindExtensions({
    onError(error) {
      context.extensionErrors.push(`${error.event}: ${error.error}`);
    },
  });
}

/** Assert that nothing reached the provider while the earlier extension holds session start. */
async function assertHeldUntilSetup(context: Fixture, hold: Hold): Promise<void> {
  await hold.reached;
  // Without the wait, the request leaves within milliseconds of reaching this point.
  await delay(100);
  assert.deepEqual(context.requests, [], "no request is sent before this extension's setup");
  assert.equal(context.setup.done, false);
  hold.release();
}

function assistantStopReasons(session: AgentSession): unknown[] {
  return session.sessionManager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "assistant"
        ? [entry.message.stopReason]
        : [],
    );
}

test("a prompt sent while session start runs waits for this extension's setup", async (t) => {
  const context = await fixture(t, { imageGeneration: true, webRun: false });
  const { hold, extension } = slowSessionStart();
  const session = await openSession(context, {
    provider: "openai-codex",
    model: "gpt-6.2-sol",
    slow: extension,
  });
  t.after(() => session.dispose());
  const bound = bind(context, session);
  await hold.started;
  const prompted = session.prompt("Reply with ok.", { expandPromptTemplates: false });
  await assertHeldUntilSetup(context, hold);
  await bound;
  await prompted;

  assert.equal(context.requests.length, 1);
  const request = context.requests[0];
  assert.ok(request);
  assert.equal(request.afterSetup, true);
  assertCodexToolDeclarations(request.body);
  assert.deepEqual(assistantStopReasons(session), ["stop"]);
  assert.deepEqual(context.extensionErrors, []);
});

test("a user message another extension sends during session start waits too", async (t) => {
  const context = await fixture(t, { imageGeneration: true, webRun: false });
  const { hold, extension } = slowSessionStart("Reply with ok.");
  const session = await openSession(context, {
    provider: "openai-codex",
    model: "gpt-6.2-sol",
    slow: extension,
  });
  t.after(() => session.dispose());
  const bound = bind(context, session);
  await assertHeldUntilSetup(context, hold);
  await bound;
  await session.waitForIdle();

  assert.equal(context.requests.length, 1);
  const request = context.requests[0];
  assert.ok(request);
  assert.equal(request.afterSetup, true);
  assertCodexToolDeclarations(request.body);
  assert.deepEqual(assistantStopReasons(session), ["stop"]);
  assert.deepEqual(context.extensionErrors, []);
});

test("compaction before the first prompt of a resumed session waits and uses its settings", async (t) => {
  const context = await fixture(t, { imageGeneration: true, webRun: false, responsesLite: false });
  const sessionDir = join(context.agentDir, "sessions");
  const model = context.modelRuntime.getModel("openai-codex", "gpt-6.2-sol");
  assert.ok(model);

  // A session whose last reply filled the context window, with Responses Lite applied to it.
  const earlier = SessionManager.create(context.cwd, sessionDir);
  const file = earlier.getSessionFile();
  assert.ok(file);
  earlier.appendCustomEntry(SESSION_SETTINGS_TYPE, {
    version: 1,
    sessionId: earlier.getSessionId(),
    values: { responsesLite: true },
    changes: {},
    observed: {},
  });
  const first = await openSession(context, {
    provider: "openai-codex",
    model: "gpt-6.2-sol",
    sessionManager: earlier,
  });
  await bind(context, first);
  context.usage.inputTokens = model.contextWindow - 1_000;
  await first.prompt("Reply with ok.", { expandPromptTemplates: false });
  first.dispose();
  context.usage.inputTokens = 10;
  context.requests.length = 0;
  context.setup.done = false;

  // Resume it. Pi compacts before the first prompt's run starts.
  const { hold, extension } = slowSessionStart();
  const session = await openSession(context, {
    provider: "openai-codex",
    model: "gpt-6.2-sol",
    slow: extension,
    compaction: true,
    sessionManager: SessionManager.open(file, sessionDir),
  });
  t.after(() => session.dispose());
  const bound = bind(context, session);
  await hold.started;
  const prompted = session.prompt("Reply with ok.", { expandPromptTemplates: false });
  await assertHeldUntilSetup(context, hold);
  await bound;
  await prompted;

  assert.deepEqual(
    context.requests.map((request) => [isCompaction(request.body), request.afterSetup]),
    [
      [true, true],
      [false, true],
    ],
  );
  for (const { body } of context.requests) {
    // The session's Responses Lite setting puts every tool into a leading `additional_tools` item.
    assert.equal(inputItems(body)[0]?.type, "additional_tools");
    assert.equal(body.tools, undefined);
    assertCodexToolDeclarations(body);
  }
  assert.ok(session.sessionManager.getBranch().some((entry) => entry.type === "compaction"));
  assert.deepEqual(context.extensionErrors, []);
});

test("a session on another provider declares none of the Codex tools at start", async (t) => {
  const context = await fixture(t, { imageGeneration: true, webRun: true });
  const { hold, extension } = slowSessionStart();
  const session = await openSession(context, {
    provider: "anthropic",
    model: "claude-haiku-5-5",
    slow: extension,
  });
  t.after(() => session.dispose());
  const bound = bind(context, session);
  await hold.started;
  const prompted = session.prompt("Reply with ok.", { expandPromptTemplates: false });
  await assertHeldUntilSetup(context, hold);
  await bound;
  await prompted;

  assert.equal(context.requests.length, 1);
  const request = context.requests[0];
  assert.ok(request);
  assert.equal(request.afterSetup, true);
  const names = (Array.isArray(request.body.tools) ? request.body.tools.filter(isObject) : []).map(
    (tool) => tool.name,
  );
  assert.equal(
    names.some((name) => typeof name === "string" && NAMESPACED_TOOL_NAMES.has(name)),
    false,
    `Anthropic refuses dotted tool names, got ${JSON.stringify(names)}`,
  );
  assert.deepEqual(context.extensionErrors, []);
});

test("a new session waits for its own setup", async (t) => {
  const context = await fixture(t, { imageGeneration: true, webRun: false });
  const model = context.modelRuntime.getModel("openai-codex", "gpt-6.2-sol");
  assert.ok(model);
  const holds: Hold[] = [];
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const { hold, extension } = slowSessionStart();
      holds.push(hold);
      const settingsManager = settings(false);
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime: context.modelRuntime,
        settingsManager,
        resourceLoaderOptions: {
          extensionFactories: extensions(context, extension),
          systemPromptOverride: () => "Reply with ok.",
          appendSystemPromptOverride: () => [],
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
      });
      return {
        ...(await createAgentSessionFromServices({
          services,
          sessionManager,
          ...(sessionStartEvent ? { sessionStartEvent } : {}),
          model,
          noTools: "builtin",
        })),
        services,
        diagnostics: services.diagnostics,
      };
    },
    {
      cwd: context.cwd,
      agentDir: context.agentDir,
      sessionManager: SessionManager.inMemory(context.cwd),
    },
  );
  t.after(() => runtime.dispose());

  // The first session starts without a prompt in the window.
  holds[0]?.release();
  await bind(context, runtime.session);
  context.setup.done = false;

  await runtime.newSession();
  const hold = holds[1];
  assert.ok(hold, "the new session loads the extensions again");
  const session = runtime.session;
  const bound = bind(context, session);
  await hold.started;
  const prompted = session.prompt("Reply with ok.", { expandPromptTemplates: false });
  await assertHeldUntilSetup(context, hold);
  await bound;
  await prompted;

  assert.equal(context.requests.length, 1);
  const request = context.requests[0];
  assert.ok(request);
  assert.equal(request.afterSetup, true);
  assertCodexToolDeclarations(request.body);
  assert.deepEqual(context.extensionErrors, []);
});
