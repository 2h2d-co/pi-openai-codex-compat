import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { InMemoryCredentialStore, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type ProviderStreamEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  isObject,
  requireJsonRecord,
  requireJsonRecords,
  responseUsage,
  type JsonRecord,
} from "../extensions/openai-codex-compat/codex-protocol.ts";
import { CodexTransport } from "../extensions/openai-codex-compat/codex-transport.ts";
import { CONFIG_FILE, type CodexCompatConfig } from "../extensions/openai-codex-compat/config.ts";
import { platformServiceTiers } from "../extensions/openai-codex-compat/service-tier.ts";
import { isString } from "../extensions/openai-codex-compat/value-contracts.ts";
import { describeFailure, errorLog } from "./support/error-log.ts";
import { recordSessionAtEnd } from "./support/codex-usage.ts";
import { UsageLedger } from "./support/usage-log.ts";

// Live tests of the OpenAI API route: `openai` models with an OpenAI API key.
const LIVE_TEST_ENABLED = process.env["PI_PLATFORM_LIVE_TEST"] === "1";
const LIVE_TEST_TIMEOUT_MS = 4 * 60 * 1_000;
const PROVIDER = "openai";
const API = "openai-responses";
const MODELS = ["gpt-6.2-sol", "gpt-6.3-astra"] as const;
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extensionPath = resolve(rootDir, "extensions/index.ts");

/** Tokens and cost of every live test, reported per test and for the whole run. */
const liveUsage = new UsageLedger();
after((context) => {
  liveUsage.report(context);
});

/**
 * Add a request the test sent through the transport directly, outside any session, from the
 * usage of its terminal response event.
 */
function recordTransportResponse(
  t: TestContext,
  model: Parameters<typeof responseUsage>[0],
  events: JsonRecord[],
): void {
  const terminal = events.findLast((event) => {
    const type = event["type"];
    return (
      isString(type) &&
      ["response.completed", "response.incomplete", "response.failed"].includes(type)
    );
  });
  const response = terminal?.["response"];
  if (!isObject(response)) return;
  const usage = responseUsage(model, response["usage"], undefined, Date.now());
  if (usage) liveUsage.recordRequest(t, `${model.provider}/${model.id}`, usage);
}

const toolApiObserved = new WeakSet<TestContext>();

/**
 * Count the billed OpenAI API requests that the package's `image_gen.imagegen` and `web.run`
 * tools send with `fetch` outside the session. A `web.run` search is priced from its reported
 * usage like a response of the session's model. Pi's catalog has no price for the image model, so
 * an image request's tokens are reported but left out of the run cost.
 */
function observeToolApiUsage(t: TestContext, modelRuntime: ModelRuntime): void {
  if (toolApiObserved.has(t)) return;
  toolApiObserved.add(t);
  const originalFetch = globalThis.fetch;
  const pending: Promise<void>[] = [];
  const observe = async (path: string, init: RequestInit | undefined, response: Response) => {
    // A rejected request is not billed.
    if (!response.ok) return;
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const modelId = isObject(body) && isString(body["model"]) ? body["model"] : "unknown";
    const value: unknown = await response.json();
    const usage = isObject(value) ? value["usage"] : undefined;
    const key = `${PROVIDER}/${modelId}`;
    if (!isObject(usage)) {
      t.diagnostic(
        `Usage outside the session: ${key} ${path} reported no usage, so it is not counted.`,
      );
      return;
    }
    const model = modelRuntime.getModel(PROVIDER, modelId);
    const priced = model ? responseUsage(model, usage, undefined, Date.now()) : undefined;
    if (priced) {
      liveUsage.recordRequest(t, key, priced);
      return;
    }
    const tokens = (name: string) =>
      (typeof usage[name] === "number" ? usage[name] : 0).toLocaleString("en-US");
    t.diagnostic(
      `Unpriced usage outside the session: ${key}: 1 requests, ${tokens("input_tokens")} input and ` +
        `${tokens("output_tokens")} output tokens. Pi's catalog has no price for it, so the run cost leaves it out.`,
    );
  };
  globalThis.fetch = async (input, init) => {
    const response = await originalFetch(input, init);
    const url = input instanceof Request ? input.url : String(input);
    const path = new URL(url).pathname;
    if (/\/(images\/generations|images\/edits|alpha\/search)$/.test(path)) {
      pending.push(
        observe(path, init, response.clone()).catch((error: unknown) => {
          const kind = error instanceof Error ? error.name : "unknown error";
          t.diagnostic(`Usage outside the session: the ${path} usage could not be read (${kind}).`);
        }),
      );
    }
    return response;
  };
  t.after(async () => {
    globalThis.fetch = originalFetch;
    await Promise.all(pending);
  });
}

function liveApiKey(): string {
  const apiKey = process.env["PI_PLATFORM_LIVE_API_KEY"];
  assert.ok(apiKey, "PI_PLATFORM_LIVE_API_KEY is required when PI_PLATFORM_LIVE_TEST=1");
  return apiKey;
}

type ObservedTraffic = { connections: string[]; frames: JsonRecord[] };

/** Record every real WebSocket connection and `response.create` frame. */
function observeWebSocketTraffic(t: TestContext): ObservedTraffic {
  const traffic: ObservedTraffic = { connections: [], frames: [] };
  const OriginalWebSocket = globalThis.WebSocket;
  class ObservedWebSocket extends OriginalWebSocket {
    constructor(url: string | URL, protocols?: string | string[] | WebSocketInit) {
      super(url, protocols);
      traffic.connections.push(String(url));
    }

    override send(data: Parameters<WebSocket["send"]>[0]): void {
      assert.ok(isString(data), "WebSocket requests must be JSON strings");
      const frame = requireJsonRecord(JSON.parse(data));
      // OpenAI API requests carry no Codex metadata.
      assert.equal(Object.hasOwn(frame, "client_metadata"), false);
      traffic.frames.push(frame);
      super.send(data);
    }
  }
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: ObservedWebSocket,
  });
  t.after(() => {
    Object.defineProperty(globalThis, "WebSocket", {
      configurable: true,
      writable: true,
      value: OriginalWebSocket,
    });
  });
  return traffic;
}

const HISTORY_INSTRUCTIONS = [
  "You are a deterministic conversation-history verifier.",
  "Collect the exact inner value of each <history-item> tag in the user messages, in",
  "chronological order. Respond with only those values, one value per line, without any",
  "other text.",
].join(" ");

async function createLiveHost(
  t: TestContext,
  modelId: string,
  options: {
    config?: Partial<CodexCompatConfig>;
    customTools?: ToolDefinition[];
    builtinTools?: string[];
    systemPrompt?: string;
    sessionManager?: SessionManager;
    compactable?: boolean;
    onProviderStreamEvent?: (event: ProviderStreamEvent) => void;
    onNotice?: (message: string) => void;
  } = {},
): Promise<AgentSession> {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-platform-live-host-"));
  const cwd = join(tempRoot, "cwd");
  const agentDir = join(tempRoot, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, CONFIG_FILE),
    JSON.stringify({
      speed: "standard",
      applyPatch: false,
      imageGeneration: false,
      videoView: true,
      webRun: false,
      webSearch: "disabled",
      textVerbosity: "low",
      reasoningSummary: "auto",
      ...options.config,
    }),
  );
  const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
    await rm(tempRoot, { recursive: true, force: true });
  });

  const credentials = new InMemoryCredentialStore();
  await credentials.modify(PROVIDER, async () => ({ type: "api_key", key: liveApiKey() }));
  const modelRuntime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    allowModelNetwork: false,
  });
  const model = modelRuntime.getModel(PROVIDER, modelId);
  assert.ok(model, `Pi does not provide ${PROVIDER}/${modelId}`);
  observeToolApiUsage(t, modelRuntime);
  const settingsManager = SettingsManager.inMemory({
    defaultThinkingLevel: "medium",
    retry: { enabled: false, provider: { timeoutMs: 90_000, maxRetries: 0 } },
    compaction: { enabled: false, ...(options.compactable ? { keepRecentTokens: 1 } : {}) },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalExtensionPaths: [extensionPath],
    extensionFactories: options.onProviderStreamEvent
      ? [
          {
            name: "provider-stream-events",
            factory: (pi: ExtensionAPI) => {
              pi.on("provider_stream_event", (event) => options.onProviderStreamEvent?.(event));
            },
          },
        ]
      : [],
    systemPromptOverride: () => options.systemPrompt ?? HISTORY_INSTRUCTIONS,
    appendSystemPromptOverride: () => [],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const customTools = options.customTools ?? [];
  // The session is in memory, so its usage is read before the test ends, also when it fails.
  const sessionManager = options.sessionManager ?? SessionManager.inMemory(cwd);
  recordSessionAtEnd(liveUsage, t, sessionManager);
  const result = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    settingsManager,
    sessionManager,
    resourceLoader,
    model,
    thinkingLevel: "medium",
    ...(options.builtinTools
      ? { tools: [...options.builtinTools, ...customTools.map((tool) => tool.name)] }
      : { noTools: customTools.length > 0 ? "builtin" : "all" }),
    customTools,
  });
  const errors = errorLog(t);
  result.session.subscribe((event) => {
    if (event.type === "message_end") errors.response(event.message);
  });
  await result.session.bindExtensions({
    uiContext: {
      ...result.session.extensionRunner.getUIContext(),
      notify: (message, level) => {
        errors.notice(message, level);
        options.onNotice?.(message);
      },
    },
    onError: (error) => errors.extensionError(error.event, error.error),
  });
  t.after(() => result.session.dispose());
  return result.session;
}

function assistantMessages(session: AgentSession): AssistantMessage[] {
  return session.sessionManager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
    );
}

/** The latest reply, which the package's provider produced over the OpenAI API WebSocket. */
function latestAssistant(session: AgentSession): AssistantMessage {
  const message = assistantMessages(session).at(-1);
  assert.ok(message, "Pi did not persist an assistant message");
  assert.equal(message.errorMessage, undefined, describeFailure(message));
  assert.deepEqual(
    { provider: message.provider, api: message.api, model: message.model },
    { provider: PROVIDER, api: API, model: session.model?.id },
  );
  const request = message.diagnostics?.find(
    (diagnostic) =>
      diagnostic.type === "codex_transport_request" &&
      diagnostic.details?.["requestKind"] === "turn",
  );
  assert.ok(request, "The package's transport did not serve the request.");
  assert.equal(request.details?.["selectedTransport"], "websocket");
  return message;
}

function assistantText(message: AssistantMessage): string {
  return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function responseLines(text: string): string[] {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function frameInput(frame: JsonRecord): JsonRecord[] {
  assert.equal(frame["type"], "response.create");
  return requireJsonRecords(frame["input"]);
}

for (const modelId of MODELS) {
  test(
    `live OpenAI API ${modelId} keeps text history over a continued WebSocket`,
    { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
    async (t) => {
      const traffic = observeWebSocketTraffic(t);
      const streamEvents: ProviderStreamEvent[] = [];
      const session = await createLiveHost(t, modelId, {
        onProviderStreamEvent: (event) => streamEvents.push(event),
      });
      const values = ["text-alpha", "text-bravo", "text-charlie"];
      let continued = 0;
      for (let index = 0; index < values.length; index++) {
        const frameStart = traffic.frames.length;
        await session.prompt(`<history-item>${values[index]}</history-item>`, {
          expandPromptTemplates: false,
        });
        const assistant = latestAssistant(session);
        assert.equal(assistant.stopReason, "stop");
        assert.deepEqual(responseLines(assistantText(assistant)), values.slice(0, index + 1));
        const turnEvents = streamEvents.splice(0);
        assert.ok(turnEvents.length > 0, "No provider stream events were forwarded.");
        for (const event of turnEvents) {
          assert.deepEqual(
            { provider: event.provider, api: event.api, model: event.model },
            { provider: PROVIDER, api: API, model: modelId },
          );
        }
        const frames = traffic.frames.slice(frameStart);
        if (index === 0) {
          // The first turn prewarms the prompt and continues from the warmup response.
          const prewarm = frames.find((frame) => frame["generate"] === false);
          assert.ok(prewarm, "Missing WebSocket prewarm frame");
          assert.equal(
            frameInput(prewarm).some((item) => item["role"] === "user"),
            false,
          );
        }
        const frame = frames.at(-1);
        assert.ok(frame);
        if (isString(frame["previous_response_id"])) {
          continued += 1;
          // A continuation sends only the new user message.
          assert.equal(frameInput(frame).length, 1);
          assert.match(JSON.stringify(frameInput(frame)), new RegExp(values[index] ?? ""));
        }
      }
      assert.equal(continued, values.length);
      assert.ok(traffic.connections.every((url) => url === "wss://api.openai.com/v1/responses"));
      t.diagnostic(`${modelId}: ${String(traffic.connections.length)} WebSocket connection(s)`);
    },
  );

  test(
    `live OpenAI API ${modelId} edits a file with apply_patch and runs exec_command`,
    { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
    async (t) => {
      const traffic = observeWebSocketTraffic(t);
      const session = await createLiveHost(t, modelId, {
        config: { applyPatch: true, shellTool: "unified_exec" },
        // Pi activates only listed tools, so the list names the package tools that replace
        // `bash`, `edit`, and `write`.
        builtinTools: [
          "read",
          "bash",
          "edit",
          "write",
          "apply_patch",
          "exec_command",
          "write_stdin",
        ],
        systemPrompt:
          "You are a coding agent. Use apply_patch for every file edit and exec_command for shell commands. Be brief.",
      });
      assert.deepEqual(session.getActiveToolNames().toSorted(), [
        "apply_patch",
        "exec_command",
        "read",
        "write_stdin",
      ]);
      const marker = `patched-${Date.now().toString(36)}`;
      await session.prompt(
        `Create the file notes.txt containing exactly the line ${marker} with apply_patch. Then run \`cat notes.txt\` with exec_command and reply with its output only.`,
        { expandPromptTemplates: false },
      );
      const calls = assistantMessages(session).flatMap((message) =>
        message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : [])),
      );
      assert.ok(calls.includes("apply_patch"), `Tool calls: ${calls.join(", ")}`);
      assert.ok(calls.includes("exec_command"), `Tool calls: ${calls.join(", ")}`);
      const content = await readFile(join(session.sessionManager.getCwd(), "notes.txt"), "utf8");
      assert.equal(content.trim(), marker);
      const final = latestAssistant(session);
      assert.equal(final.stopReason, "stop");
      assert.match(assistantText(final), new RegExp(marker));
      // apply_patch travels as a custom grammar tool, and its call replays as one.
      const declared = traffic.frames.flatMap((frame) =>
        Array.isArray(frame["tools"]) ? requireJsonRecords(frame["tools"]) : [],
      );
      assert.ok(
        declared.some((tool) => tool["name"] === "apply_patch" && tool["type"] === "custom"),
      );
      assert.ok(
        traffic.frames.some((frame) =>
          frameInput(frame).some((item) => item["type"] === "custom_tool_call_output"),
        ),
      );
    },
  );

  test(
    `live OpenAI API ${modelId} sends Standard, Fast, and Ultrafast and prices each by the served tier`,
    { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
    async (t) => {
      const traffic = observeWebSocketTraffic(t);
      const notices: string[] = [];
      const values = Array.from({ length: 200 }, (_, index) => `value-${String(index + 1)}`);
      const prompt = values.map((value) => `<history-item>${value}</history-item>`).join("\n");
      const rates: Record<string, number> = {};
      // The OpenAI API rejects Ultrafast for GPT-6.3 Astra with HTTP 400, so the package sends no
      // tier and its Ultrafast requests run and are priced at Standard.
      const offersUltrafast = platformServiceTiers(modelId).has("ultrafast");
      // GPT-6.2 Ultrafast costs 3 times Standard through February 28, 2027, Pacific time.
      const ultrafastMultiplier = Date.now() < Date.parse("2027-03-01T08:00:00Z") ? 3 : 6;
      for (const [speed, serviceTier, multiplier] of [
        ["standard", undefined, 1],
        ["fast", "priority", 2],
        offersUltrafast
          ? (["ultrafast", "ultrafast", ultrafastMultiplier] as const)
          : (["ultrafast", undefined, 1] as const),
      ] as const) {
        const servedTiers: string[] = [];
        const session = await createLiveHost(t, modelId, {
          config: { speed },
          onNotice: (message) => notices.push(message),
          onProviderStreamEvent: (event) => {
            const data = requireJsonRecord(event.data);
            const response = data["response"];
            if (data["type"] === "response.completed" && isObject(response)) {
              const tier = response["service_tier"];
              servedTiers.push(isString(tier) ? tier : "missing");
            }
          },
        });
        let firstText: number | undefined;
        let end: number | undefined;
        session.subscribe((event) => {
          if (
            event.type === "message_update" &&
            event.assistantMessageEvent.type === "text_delta"
          ) {
            firstText ??= performance.now();
          }
          if (event.type === "message_end" && event.message.role === "assistant") {
            end = performance.now();
          }
        });
        const frameStart = traffic.frames.length;
        await session.prompt(prompt, { expandPromptTemplates: false });
        const assistant = latestAssistant(session);
        assert.equal(assistant.stopReason, "stop");
        assert.deepEqual(responseLines(assistantText(assistant)), values);
        const frames = traffic.frames
          .slice(frameStart)
          .filter((frame) => frame["generate"] !== false);
        for (const frame of frames) assert.equal(frame["service_tier"], serviceTier, speed);
        // The OpenAI API reports the tier that served the request.
        const served = servedTiers.at(-1);
        t.diagnostic(`${modelId} ${speed}: served ${String(served)}`);
        const model = session.model;
        assert.ok(model);
        const { usage } = assistant;
        const standardCost =
          (usage.input * model.cost.input +
            usage.output * model.cost.output +
            usage.cacheRead * model.cost.cacheRead +
            usage.cacheWrite * model.cost.cacheWrite) /
          1_000_000;
        const servedMultiplier =
          served === "fast" || served === "priority"
            ? 2
            : served === "ultrafast"
              ? ultrafastMultiplier
              : 1;
        assert.ok(Math.abs(usage.cost.total - standardCost * servedMultiplier) < 1e-12, speed);
        assert.equal(servedMultiplier, multiplier, `${speed} was served as ${String(served)}`);
        assert.ok(firstText !== undefined && end !== undefined, "The reply text was streamed.");
        rates[speed] = assistantText(assistant).length / (Math.max(end - firstText, 1) / 1_000);
      }
      const { standard, ultrafast } = rates;
      assert.ok(standard !== undefined && ultrafast !== undefined);
      t.diagnostic(
        `${modelId} text generation: ${Object.entries(rates)
          .map(([speed, rate]) => `${speed} ${rate.toFixed(0)}`)
          .join(", ")} characters per second`,
      );
      if (!offersUltrafast) {
        assert.ok(
          notices.includes(
            `The OpenAI API does not offer Ultrafast for ${modelId}, so its requests run at Standard speed.`,
          ),
          "The missing Ultrafast was announced.",
        );
        return;
      }
      assert.ok(
        ultrafast >= standard * 2,
        `Ultrafast generated ${ultrafast.toFixed(0)} characters per second, Standard ${standard.toFixed(0)}`,
      );
    },
  );
}

test(
  "live OpenAI API gpt-6.2-sol compacts natively and continues from the checkpoint",
  { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
  async (t) => {
    const traffic = observeWebSocketTraffic(t);
    const session = await createLiveHost(t, "gpt-6.2-sol", { compactable: true });
    await session.prompt("<history-item>text-alpha</history-item>", {
      expandPromptTemplates: false,
    });
    const turn = latestAssistant(session);
    const compactionStart = traffic.frames.length;
    const compacted = await session.compact();
    assert.match(compacted.summary, /^OpenAI API remote compaction checkpoint/);
    const compaction = traffic.frames.slice(compactionStart).at(-1);
    assert.ok(compaction, "Missing WebSocket compaction frame");
    // The compaction request continues the turn's response with only the trigger.
    assert.equal(compaction["previous_response_id"], turn.responseId);
    assert.deepEqual(frameInput(compaction), [{ type: "compaction_trigger" }]);
    assert.ok(session.sessionManager.getBranch().some((entry) => entry.type === "compaction"));

    await session.prompt("<history-item>text-bravo</history-item>", {
      expandPromptTemplates: false,
    });
    assert.deepEqual(responseLines(assistantText(latestAssistant(session))), [
      "text-alpha",
      "text-bravo",
    ]);
    // A resumed session sends the checkpoint's compaction item on a new connection.
    const resumed = await createLiveHost(t, "gpt-6.2-sol", {
      compactable: true,
      sessionManager: session.sessionManager,
    });
    const resumedStart = traffic.frames.length;
    await resumed.prompt("<history-item>text-charlie</history-item>", {
      expandPromptTemplates: false,
    });
    assert.deepEqual(responseLines(assistantText(latestAssistant(resumed))), [
      "text-alpha",
      "text-bravo",
      "text-charlie",
    ]);
    const resumedFrame = traffic.frames.slice(resumedStart).at(-1);
    assert.ok(resumedFrame);
    assert.ok(frameInput(resumedFrame).some((item) => item["type"] === "compaction"));
  },
);

test(
  "live OpenAI API gpt-6.2-sol generates a transparent image with image_gen.imagegen",
  { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
  async (t) => {
    const session = await createLiveHost(t, "gpt-6.2-sol", {
      config: { imageGeneration: true },
      builtinTools: ["read", "image_gen.imagegen"],
      systemPrompt: "You are an assistant. Use image_gen.imagegen when asked for an image.",
    });
    assert.ok(session.getActiveToolNames().includes("image_gen.imagegen"));
    // The hosted video viewer needs a ChatGPT login.
    assert.equal(session.getActiveToolNames().includes("video_view"), false);
    await session.prompt(
      "Generate a simple flat sticker of a red cube on a transparent background. Reply with one word when done.",
      { expandPromptTemplates: false },
    );
    const result = session.sessionManager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "message" &&
        entry.message.role === "toolResult" &&
        entry.message.toolName === "image_gen.imagegen"
          ? [entry.message]
          : [],
      )
      .at(-1);
    assert.ok(result, "The model did not call image_gen.imagegen.");
    assert.equal(
      result.isError,
      false,
      JSON.stringify(result.content.filter((block) => block.type === "text")),
    );
    const image = result.content.find((block) => block.type === "image");
    assert.ok(image?.type === "image");
    // Byte 25 of a PNG is its colour type; 6 is RGB with an alpha channel.
    assert.equal(Buffer.from(image.data, "base64")[25], 6);
    assert.equal(latestAssistant(session).stopReason, "stop");

    await session.prompt(
      "Edit that image: make the cube blue and put it on a solid white background. Reply with one word when done.",
      { expandPromptTemplates: false },
    );
    const edited = session.sessionManager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "message" &&
        entry.message.role === "toolResult" &&
        entry.message.toolName === "image_gen.imagegen"
          ? [entry.message]
          : [],
      )
      .at(-1);
    assert.ok(edited && edited !== result, "The model did not edit the image.");
    assert.equal(edited.isError, false);
    assert.ok(isObject(edited.details));
    assert.equal(edited.details["operation"], "edit");
  },
);

test(
  "live OpenAI API gpt-6.2-sol searches with web.run",
  { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
  async (t) => {
    const session = await createLiveHost(t, "gpt-6.2-sol", {
      config: { webRun: true, webSearch: "cached" },
      builtinTools: ["read", "web.run"],
      systemPrompt: "You are an assistant. Use web.run to look things up. Be brief.",
    });
    assert.ok(session.getActiveToolNames().includes("web.run"));
    await session.prompt(
      "Use web.run to search for the capital city of Australia, then answer with the city name only.",
      { expandPromptTemplates: false },
    );
    const result = session.sessionManager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "message" &&
        entry.message.role === "toolResult" &&
        entry.message.toolName === "web.run"
          ? [entry.message]
          : [],
      )
      .at(-1);
    assert.ok(result, "The model did not call web.run.");
    assert.equal(result.isError, false);
    assert.match(assistantText(latestAssistant(session)), /Canberra/);
  },
);

test(
  "live OpenAI API gpt-6.2-sol accepts a hosted tool added after a client tool call",
  { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
  async (t) => {
    // The OpenAI API rejects `web_search` on a connection that answered a client tool call
    // without it, so the transport opens a new connection for the request that adds it.
    const traffic = observeWebSocketTraffic(t);
    const transport = new CodexTransport();
    const model = (
      await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false })
    ).getModel(PROVIDER, "gpt-6.2-sol");
    assert.ok(model);
    const sessionId = `platform-live-${Date.now().toString(36)}`;
    t.after(() => transport.close(sessionId));
    const exec = {
      type: "function",
      name: "exec_command",
      description: "Run a shell command.",
      parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
      strict: false,
    };
    const prompt = [
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "Use tools when asked." }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Run `date` with exec_command." }],
      },
    ];
    const options = { apiKey: liveApiKey(), sessionId, transport: "websocket-cached" as const };
    const body = { model: model.id, store: false, stream: true, reasoning: { effort: "low" } };
    const first: JsonRecord[] = [];
    for await (const event of transport.request(
      model,
      { ...body, tools: [exec], input: prompt },
      options,
    )) {
      first.push(event);
    }
    recordTransportResponse(t, model, first);
    const response = requireJsonRecord(
      first.find((event) => event["type"] === "response.completed")?.["response"],
    );
    const call = requireJsonRecords(response["output"]).find(
      (item) => item["type"] === "function_call",
    );
    assert.ok(call, "The model did not call exec_command.");
    const followUp = [
      ...prompt,
      ...requireJsonRecords(response["output"]),
      {
        type: "function_call_output",
        call_id: call["call_id"],
        output: "Sat Dec  5 12:00:00 UTC 2026",
      },
    ];
    const second: JsonRecord[] = [];
    for await (const event of transport.request(
      model,
      { ...body, tools: [exec, { type: "web_search" }], input: followUp },
      options,
    )) {
      second.push(event);
    }
    recordTransportResponse(t, model, second);
    assert.equal(second.at(-1)?.["type"], "response.completed");
    assert.equal(traffic.connections.length, 2);
  },
);
