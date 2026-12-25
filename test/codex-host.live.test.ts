import {
  requireJsonRecord,
  requireJsonRecords,
} from "../extensions/openai-codex-compat/codex-protocol.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  InMemoryCredentialStore,
  type AssistantMessage,
  type Credential,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type InlineExtension,
  type ProviderStreamEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { isString, requireString } from "../extensions/openai-codex-compat/value-contracts.ts";
import { describeFailure, errorLog } from "./support/error-log.ts";
import { recordSessionAtEnd } from "./support/codex-usage.ts";
import { UsageLedger } from "./support/usage-log.ts";
import { Type } from "typebox";
import { CONFIG_FILE, type Speed } from "../extensions/openai-codex-compat/config.ts";
import { CodexModelCatalog } from "../extensions/openai-codex-compat/codex-model-catalog.ts";
import {
  DEFAULT_CODEX_BASE_URL,
  extractAccountId,
} from "../extensions/openai-codex-compat/codex-transport/codex-transport-request-headers.ts";
import {
  isJsonValue,
  isObject,
  type JsonRecord,
  type JsonValue,
} from "../extensions/openai-codex-compat/codex-protocol.ts";
import { NATIVE_RESPONSE_ENTRY_TYPE } from "../extensions/openai-codex-compat/native-history.ts";
import { COMPACTION_CANCELLED_CHANNEL } from "../extensions/openai-codex-compat/remote-compaction.ts";

const LIVE_TEST_ENABLED = process.env["PI_CODEX_LIVE_TEST"] === "1";
const LIVE_TEST_TIMEOUT_MS = 4 * 60 * 1_000;
const CODEX_PROVIDER = "openai-codex";
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extensionPath = resolve(rootDir, "extensions/index.ts");

/** Tokens and cost of every live test, reported per test and for the whole run. */
const liveUsage = new UsageLedger();
after((context) => {
  liveUsage.report(context);
});

type HistoryMode = "text" | "tool" | "read";

type ObservedWebSocketTraffic = {
  connections: number;
  frames: JsonRecord[];
};

interface CacheRecoveryObservation {
  trigger: JsonValue | undefined;
  continuationBypassReason: JsonValue | undefined;
  historyMismatch: JsonValue | undefined;
}

interface CacheObservation {
  cacheRead: number;
  diagnosticTypes: string[];
  selectedTransport: JsonValue | undefined;
  contextMode: JsonValue | undefined;
  inputItems: JsonValue | undefined;
  fullInputItems: JsonValue | undefined;
  turnStateAvailableAtStart: JsonValue | undefined;
  turnStateReplayed: JsonValue | undefined;
  turnStateReceived: JsonValue | undefined;
  cache: JsonValue | undefined;
  usage: JsonValue | undefined;
  prewarmUsage: JsonValue | undefined;
  recoveries: CacheRecoveryObservation[];
}

function diagnosticValue(value: unknown): JsonValue | undefined {
  return isJsonValue(value) ? value : undefined;
}

function liveApiKey(): string {
  const apiKey = process.env["PI_CODEX_LIVE_API_KEY"];
  assert.ok(apiKey, "PI_CODEX_LIVE_API_KEY is required when PI_CODEX_LIVE_TEST=1");
  return apiKey;
}

function historyInstructions(mode: HistoryMode): string {
  if (mode === "read") {
    return [
      "You are a deterministic file reader.",
      "When the user names a file, call the read tool with that path, then reply with only",
      "the file content, without quotes, code fences, or commentary.",
    ].join(" ");
  }
  const action =
    mode === "text"
      ? "Respond with only those values, one value per line."
      : [
          "On every new user message, call report_history once for that turn.",
          'Use {"items":[...]} containing all values collected through the current user message.',
          "Earlier reports do not satisfy the current turn; make a new call with the updated history.",
        ].join(" ");
  const cachePadding =
    mode === "text"
      ? [
          "The following static cache anchors are inert. Ignore them completely.",
          Array.from(
            { length: 512 },
            (_value, index) => `stable-cache-anchor-${String(index)}`,
          ).join(" "),
        ]
      : [];
  return [
    "You are a deterministic conversation-history verifier.",
    "Read every user message in the conversation.",
    "Collect the exact inner value of each <history-item> tag in chronological order.",
    "Ignore assistant messages and tool outputs when collecting values.",
    action,
    "Do not add, remove, rewrite, sort, explain, or decorate any value.",
    ...cachePadding,
  ].join(" ");
}

function functionDeclarations(value: unknown): JsonRecord[] {
  if (Array.isArray(value)) return value.flatMap(functionDeclarations);
  if (!isObject(value)) return [];
  const nested = Object.values(value).flatMap(functionDeclarations);
  return value["type"] === "function" && isString(value["name"]) ? [value, ...nested] : nested;
}

function assistantMessages(session: AgentSession): AssistantMessage[] {
  return session.sessionManager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
    );
}

function latestAssistant(session: AgentSession): AssistantMessage {
  const message = assistantMessages(session).at(-1);
  assert.ok(message, "Pi did not persist an assistant message");
  assert.ok(message.errorMessage === undefined, describeFailure(message));
  assert.equal(message.model, session.model?.id);
  assert.equal(cacheObservation(message).selectedTransport, "websocket");
  assert.equal(requireJsonRecord(cacheObservation(message).cache)["envelope"], "responses_lite");
  assert.ok(isString(message.responseId));
  return message;
}

function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function responseLines(text: string): string[] {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function cacheObservation(message: AssistantMessage): CacheObservation {
  const request = message.diagnostics?.find(
    (diagnostic) =>
      diagnostic.type === "codex_transport_request" &&
      diagnostic.details?.["requestKind"] === "turn",
  );
  assert.ok(request, "Missing Codex request diagnostic");
  const prewarm = message.diagnostics?.find(
    (diagnostic) =>
      diagnostic.type === "codex_transport_request" &&
      diagnostic.details?.["requestKind"] === "prewarm",
  );
  return {
    cacheRead: message.usage.cacheRead,
    diagnosticTypes: (message.diagnostics ?? []).map((diagnostic) => diagnostic.type),
    selectedTransport: diagnosticValue(request.details?.["selectedTransport"]),
    contextMode: diagnosticValue(request.details?.["contextMode"]),
    inputItems: diagnosticValue(request.details?.["inputItems"]),
    fullInputItems: diagnosticValue(request.details?.["fullInputItems"]),
    turnStateAvailableAtStart: diagnosticValue(request.details?.["turnStateAvailableAtStart"]),
    turnStateReplayed: diagnosticValue(request.details?.["turnStateReplayed"]),
    turnStateReceived: diagnosticValue(request.details?.["turnStateReceived"]),
    cache: diagnosticValue(request.details?.["cache"]),
    usage: diagnosticValue(request.details?.["usage"]),
    prewarmUsage: diagnosticValue(prewarm?.details?.["usage"]),
    recoveries: (message.diagnostics ?? [])
      .filter((diagnostic) => diagnostic.type === "codex_transport_recovery")
      .map((diagnostic) => ({
        trigger: diagnosticValue(diagnostic.details?.["trigger"]),
        continuationBypassReason: diagnosticValue(diagnostic.details?.["continuationBypassReason"]),
        historyMismatch: diagnosticValue(diagnostic.details?.["historyMismatch"]),
      })),
  };
}

function observeRealWebSocketTraffic(t: TestContext): ObservedWebSocketTraffic {
  const traffic: ObservedWebSocketTraffic = { connections: 0, frames: [] };
  const OriginalWebSocket = globalThis.WebSocket;
  assert.equal(typeof OriginalWebSocket, "function", "A real WebSocket runtime is required");

  class ObservedWebSocket extends OriginalWebSocket {
    constructor(url: string | URL, protocols?: string | string[] | WebSocketInit) {
      super(url, protocols);
      traffic.connections += 1;
    }

    override send(data: Parameters<WebSocket["send"]>[0]): void {
      assert.ok(isString(data), "Codex WebSocket requests must be JSON strings");
      const parsed: unknown = JSON.parse(data);
      assert.ok(isObject(parsed), "Codex WebSocket request must be a JSON object");
      assert.equal(requireJsonRecord(parsed["reasoning"])["mode"], undefined);
      // A turn id makes Codex rate-limit bursts of turns, so no request carries one.
      assert.doesNotMatch(JSON.stringify(parsed["client_metadata"] ?? {}), /turn_id/);
      traffic.frames.push(structuredClone(parsed));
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

/**
 * The conversation input of a `response.create` frame. The session's thinking level stays
 * medium, so GPT-6.2 turn requests send it as `reasoning.effort`, and no frame carries
 * a `configuration_update` item. Prewarm and compaction frames are not checked for an effort: a
 * compaction after a resume has no turn request whose settings it could copy.
 */
function frameInput(frame: JsonRecord, expectedItems?: number): JsonRecord[] {
  assert.equal(frame.type, "response.create");
  assert.ok(Array.isArray(frame.input), "Codex WebSocket frame did not contain array input");
  assert.equal(frame.input.every(isObject), true);
  const input = requireJsonRecords(frame.input);
  assert.equal(
    input.some((item) => item["type"] === "configuration_update"),
    false,
  );
  if (frame["generate"] !== false && input.at(-1)?.["type"] !== "compaction_trigger") {
    assert.equal(requireJsonRecord(frame["reasoning"])["effort"], "medium");
  }
  if (expectedItems !== undefined) assert.equal(input.length, expectedItems);
  return input;
}

function assertCurrentMarkerOnly(
  input: readonly JsonRecord[],
  values: string[],
  index: number,
): void {
  const serialized = JSON.stringify(input);
  const currentValue = values[index];
  assert.ok(currentValue);
  assert.match(serialized, new RegExp(currentValue));
  for (const prior of values.slice(0, index)) {
    assert.doesNotMatch(serialized, new RegExp(prior));
  }
}

async function createLivePiHost(
  t: TestContext,
  mode: HistoryMode,
  modelId: string,
  customTools: ToolDefinition[] = [],
  options: {
    builtinTools?: string[];
    codemode?: "on" | "only";
    sessionManager?: SessionManager;
    onProviderStreamEvent?: (event: ProviderStreamEvent) => void;
    extensions?: InlineExtension[];
    /** Let manual compaction summarize a short history. */
    compactable?: boolean;
    /** Authenticate with this token instead of the live one. */
    apiKey?: string;
    speed?: Speed;
    speedByModel?: Record<string, Speed>;
    videoView?: boolean;
    /** Replaces the history instructions. */
    systemPrompt?: string;
    /** Receives each extension notice, which the test log also records. */
    onNotice?: (message: string) => void;
  } = {},
): Promise<AgentSession> {
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-codex-live-host-"));
  const cwd = join(tempRoot, "cwd");
  const agentDir = join(tempRoot, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, CONFIG_FILE),
    JSON.stringify({
      speed: options.speed ?? "standard",
      ...(options.speedByModel ? { speedByModel: options.speedByModel } : {}),
      responsesLite: true,
      applyPatch: false,
      imageGeneration: false,
      videoView: options.videoView ?? false,
      webRun: false,
      webSearch: "disabled",
      textVerbosity: "low",
      reasoningSummary: "auto",
    }),
  );

  const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  t.after(async () => {
    if (previousAgentDir === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
    }
    await rm(tempRoot, { recursive: true, force: true });
  });

  const credentials = new InMemoryCredentialStore();
  await credentials.modify(
    CODEX_PROVIDER,
    async () =>
      ({
        type: "oauth",
        access: options.apiKey ?? liveApiKey(),
        refresh: "unused-live-test-refresh-token",
        expires: Date.now() + 60 * 60 * 1_000,
      }) satisfies Credential,
  );
  const modelRuntime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    allowModelNetwork: false,
  });
  const model = modelRuntime.getModel(CODEX_PROVIDER, modelId);
  assert.ok(model, `Pi does not provide ${CODEX_PROVIDER}/${modelId}`);

  const settingsManager = SettingsManager.inMemory({
    transport: "websocket-cached",
    defaultThinkingLevel: "medium",
    retry: {
      enabled: false,
      provider: { timeoutMs: 90_000, maxRetries: 0 },
    },
    // Manual compaction needs a history older than the retained recent tokens.
    compaction: {
      enabled: false,
      ...(options.codemode || options.compactable ? { keepRecentTokens: 1 } : {}),
    },
    ...(options.codemode ? { codemode: { mode: options.codemode } } : {}),
  });
  const extensionFactories: InlineExtension[] = [
    ...(options.codemode ? [createCodemodeExtension()] : []),
    ...(options.extensions ?? []),
    ...(options.onProviderStreamEvent
      ? [
          {
            name: "provider-stream-events",
            factory: (pi: ExtensionAPI) => {
              pi.on("provider_stream_event", (event) => options.onProviderStreamEvent?.(event));
            },
          },
        ]
      : []),
  ];
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalExtensionPaths: [extensionPath],
    extensionFactories,
    systemPromptOverride: () => options.systemPrompt ?? historyInstructions(mode),
    appendSystemPromptOverride: () => [],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);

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
    // Replace only notify in Pi's no-op UI, so extension notices reach the test log.
    uiContext: {
      ...result.session.extensionRunner.getUIContext(),
      notify: (message, level) => {
        errors.notice(message, level);
        options.onNotice?.(message);
      },
    },
    onError: (error) => {
      errors.extensionError(error.event, error.error);
    },
  });
  if (options.codemode) {
    result.session.setActiveToolsByName([...result.session.getActiveToolNames(), "codemode"]);
  }
  t.after(() => result.session.dispose());
  return result.session;
}

for (const modelId of ["gpt-6.2-sol", "gpt-6.3-astra"]) {
  test(
    `live Pi host ${modelId} preserves text conversation history through Codex`,
    { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
    async (t) => {
      const traffic = observeRealWebSocketTraffic(t);
      const streamEvents: ProviderStreamEvent[] = [];
      const session = await createLivePiHost(t, "text", modelId, [], {
        onProviderStreamEvent: (event) => streamEvents.push(event),
      });
      const values = ["text-alpha", "text-bravo", "text-charlie"];
      const cache: CacheObservation[] = [];
      let previousResponseId: string | undefined;

      for (let index = 0; index < values.length; index++) {
        const frameStart = traffic.frames.length;
        await session.prompt(`<history-item>${values[index]}</history-item>`, {
          expandPromptTemplates: false,
        });
        const promptFrames = traffic.frames.slice(frameStart);

        const assistant = latestAssistant(session);
        cache.push(cacheObservation(assistant));
        assert.equal(assistant.stopReason, "stop");
        // Pi's provider_stream_event hook receives the parsed WebSocket events of the turn.
        const turnEvents = streamEvents.splice(0);
        assert.ok(turnEvents.length > 0, "No provider stream events were forwarded.");
        for (const event of turnEvents) {
          assert.deepEqual(
            { provider: event.provider, api: event.api, model: event.model },
            { provider: CODEX_PROVIDER, api: "openai-codex-responses", model: modelId },
          );
        }
        const completed = turnEvents.filter(
          (event) => requireJsonRecord(event.data)["type"] === "response.completed",
        );
        assert.equal(completed.length, 1);
        assert.equal(
          requireJsonRecord(requireJsonRecord(completed[0]?.data)["response"])["id"],
          assistant.responseId,
        );
        assert.deepEqual(responseLines(assistantText(assistant)), values.slice(0, index + 1));
        if (index === 0) {
          const prewarm = promptFrames.find((frame) => frame["generate"] === false);
          assert.ok(prewarm, "Missing WebSocket prewarm frame");
          assert.equal(
            frameInput(prewarm, 2).some((item) => item.role === "user"),
            false,
          );
        }
        const frame = promptFrames.at(-1);
        assert.ok(frame, `Missing WebSocket frame for text turn ${String(index + 1)}`);
        if (previousResponseId) {
          if (frame.previous_response_id === previousResponseId) {
            assertCurrentMarkerOnly(frameInput(frame, 1), values, index);
          } else {
            assert.equal(frame.previous_response_id, undefined);
            const serialized = JSON.stringify(frameInput(frame));
            for (const value of values.slice(0, index + 1)) {
              assert.match(serialized, new RegExp(value));
            }
          }
        } else {
          assert.ok(isString(frame.previous_response_id));
          assertCurrentMarkerOnly(frameInput(frame, 1), values, index);
        }
        previousResponseId = assistant.responseId;
      }
      assert.ok(traffic.frames.length >= values.length + 1);
      assert.ok(traffic.connections >= 1);
      t.diagnostic(`text cache observations: ${JSON.stringify(cache)}`);
    },
  );

  test(
    `live Pi host ${modelId} preserves tool conversation history through Codex`,
    { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
    async (t) => {
      const traffic = observeRealWebSocketTraffic(t);
      const reports: string[][] = [];
      const reportHistory = defineTool({
        name: "report_history",
        label: "Report History",
        description: "Report every user-provided history item in chronological order.",
        parameters: Type.Object({
          items: Type.Array(Type.String()),
        }),
        async execute(_toolCallId, params) {
          reports.push([...params.items]);
          return {
            content: [{ type: "text", text: "History report accepted." }],
            details: {},
            terminate: true,
          };
        },
      });
      const session = await createLivePiHost(t, "tool", modelId, [reportHistory]);
      assert.deepEqual(session.getActiveToolNames(), ["report_history"]);
      const values = ["tool-alpha", "tool-bravo", "tool-charlie"];
      const cache: CacheObservation[] = [];
      let previousResponseId: string | undefined;

      for (let index = 0; index < values.length; index++) {
        const frameStart = traffic.frames.length;
        await session.prompt(
          [
            `<history-item>${values[index]}</history-item>`,
            "Call report_history exactly once now. Do not respond with text.",
          ].join("\n"),
          {
            expandPromptTemplates: false,
          },
        );
        const promptFrames = traffic.frames.slice(frameStart);

        const assistant = latestAssistant(session);
        assert.equal(
          assistant.stopReason,
          "toolUse",
          JSON.stringify(
            assistant.content.map((block) => ({
              type: block.type,
              text: block.type === "text" ? block.text : undefined,
              thinking: block.type === "thinking" ? block.thinking : undefined,
            })),
          ),
        );
        assert.deepEqual(reports[index], values.slice(0, index + 1));
        cache.push(cacheObservation(assistant));
        assert.equal(
          assistant.content.some(
            (block) => block.type === "toolCall" && block.name === "report_history",
          ),
          true,
        );
        if (index === 0) {
          const prewarm = promptFrames.find((frame) => frame["generate"] === false);
          assert.ok(prewarm, "Missing WebSocket prewarm frame");
          assert.equal(
            frameInput(prewarm, 2).some((item) => item.role === "user"),
            false,
          );
        }
        const frame = promptFrames.at(-1);
        assert.ok(frame, `Missing WebSocket frame for tool turn ${String(index + 1)}`);
        let input: JsonRecord[];
        if (previousResponseId) {
          if (frame.previous_response_id === previousResponseId) {
            input = frameInput(frame, 2);
            assert.equal(input[0]?.type, "function_call_output");
            assert.equal(input[1]?.role, "user");
            assertCurrentMarkerOnly(input, values, index);
          } else {
            assert.equal(frame.previous_response_id, undefined);
            input = frameInput(frame);
            const serialized = JSON.stringify(input);
            for (const value of values.slice(0, index + 1)) {
              assert.match(serialized, new RegExp(value));
            }
          }
        } else {
          assert.ok(isString(frame.previous_response_id));
          input = frameInput(frame, 1);
          assertCurrentMarkerOnly(input, values, index);
        }
        previousResponseId = assistant.responseId;
      }
      assert.ok(traffic.frames.length >= values.length + 1);
      assert.ok(traffic.connections >= 1);
      // Without a turn id, Codex returns tool calls without metadata objects, so they round-trip
      // through Pi's messages and no native override is stored.
      assert.equal(
        session.sessionManager
          .getBranch()
          .some(
            (entry) => entry.type === "custom" && entry.customType === NATIVE_RESPONSE_ENTRY_TYPE,
          ),
        false,
      );
      t.diagnostic(`tool cache observations: ${JSON.stringify(cache)}`);
    },
  );

  test(
    `live Pi host ${modelId} sends Pi's strict built-in tool schemas and reads a file through Codex`,
    { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
    async (t) => {
      // Pi's built-in tools request JSON-schema constrained sampling. Codex rejects
      // `strict: true` unless the schema is the strict subset, so a real request with the
      // built-in `read` tool is the only proof that serialization matches upstream.
      const traffic = observeRealWebSocketTraffic(t);
      const session = await createLivePiHost(t, "read", modelId, [], { builtinTools: ["read"] });
      assert.deepEqual(session.getActiveToolNames(), ["read"]);
      const marker = `strict-read-${Date.now().toString(36)}`;
      await writeFile(join(session.sessionManager.getCwd(), "marker.txt"), `${marker}\n`);
      await session.prompt("Read the file marker.txt in the working directory.", {
        expandPromptTemplates: false,
      });
      // Only WebSocket frames are observed. A session that fell back to SSE sends no frame, so
      // check the transport first rather than report a missing declaration.
      const final = latestAssistant(session);
      // Tool declarations travel either in the top-level tools list or anchored to
      // system messages as additional_tools; search every declaration in every frame.
      const readTool = traffic.frames
        .flatMap(functionDeclarations)
        .find((tool) => tool["name"] === "read");
      assert.ok(readTool, "The request declared the built-in read tool.");
      assert.equal(readTool["strict"], true);
      assert.equal(requireJsonRecord(readTool["parameters"])["additionalProperties"], false);
      const messages = assistantMessages(session);
      assert.ok(
        messages.some((message) =>
          message.content.some((block) => block.type === "toolCall" && block.name === "read"),
        ),
        "Codex called the read tool.",
      );
      assert.equal(final.stopReason, "stop", describeFailure(final));
      assert.match(
        final.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
        new RegExp(marker),
      );
    },
  );
}

for (const codemode of ["on", "only"] as const) {
  test(
    `live Pi host native compaction continues the turn request under codemode ${codemode} mode`,
    { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
    async (t) => {
      const traffic = observeRealWebSocketTraffic(t);
      const lookup = defineTool({
        name: "lookup_value",
        label: "Lookup",
        description: "Look up a stored value by key.",
        parameters: Type.Object({ key: Type.String() }),
        // An output schema makes codemode `on` mode append the script call to the description.
        outputSchema: Type.Object({ value: Type.String() }),
        async execute() {
          return {
            content: [{ type: "text", text: "unused" }],
            structuredContent: { value: "unused" },
            details: {},
          };
        },
      });
      const session = await createLivePiHost(t, "text", "gpt-6.2-sol", [lookup], { codemode });
      await session.prompt("<history-item>text-alpha</history-item>", {
        expandPromptTemplates: false,
      });
      const turn = latestAssistant(session);
      const prewarm = traffic.frames.find((frame) => frame["generate"] === false);
      assert.ok(prewarm, "Missing WebSocket prewarm frame");
      // Responses Lite groups function tools in a namespace.
      const additionalTools = (frame: JsonRecord) =>
        requireJsonRecords(
          frameInput(frame).find((item) => item.type === "additional_tools")?.["tools"],
        );
      const declared = additionalTools(prewarm).flatMap((tool) =>
        tool.type === "namespace" ? requireJsonRecords(tool["tools"]) : [tool],
      );
      assert.ok(
        declared.some((tool) => tool.name === "codemode"),
        "codemode is not declared",
      );
      const lookupDeclaration = declared.find((tool) => tool.name === lookup.name);
      if (codemode === "on") {
        assert.match(
          requireString(lookupDeclaration?.["description"], "lookup_value description"),
          /Codemode: `tools.lookup_value\(args\)` resolves to `\{ value \}`\./,
        );
      } else {
        assert.equal(lookupDeclaration, undefined);
      }

      // The compaction request declares the turn's tools, so the transport
      // continues the turn's response instead of resending the whole prefix.
      const compactionStart = traffic.frames.length;
      await session.compact();
      const compaction = traffic.frames.slice(compactionStart).at(-1);
      assert.ok(compaction, "Missing WebSocket compaction frame");
      assert.equal(compaction["previous_response_id"], turn.responseId);
      assert.deepEqual(frameInput(compaction), [{ type: "compaction_trigger" }]);
      assert.ok(
        session.sessionManager.getBranch().some((entry) => entry.type === "compaction"),
        "Pi did not record the native compaction",
      );

      await session.prompt("<history-item>text-bravo</history-item>", {
        expandPromptTemplates: false,
      });
      assert.deepEqual(responseLines(assistantText(latestAssistant(session))), [
        "text-alpha",
        "text-bravo",
      ]);

      // A fresh extension load, as after a resume, has no turn request yet. Its
      // compaction declares the tools the session saved for the last turn.
      const resumed = await createLivePiHost(t, "text", "gpt-6.2-sol", [lookup], {
        codemode,
        sessionManager: session.sessionManager,
      });
      const resumedStart = traffic.frames.length;
      await resumed.compact();
      const resumedCompaction = traffic.frames.slice(resumedStart).at(-1);
      assert.ok(resumedCompaction, "Missing WebSocket compaction frame after resume");
      assert.equal(resumedCompaction["previous_response_id"], undefined);
      assert.deepEqual(frameInput(resumedCompaction).at(-1), { type: "compaction_trigger" });
      assert.deepEqual(additionalTools(resumedCompaction), additionalTools(prewarm));
    },
  );
}

// Another model can return a call whose name is no tool name, such as a whole shell command, and
// Pi answers it "not found". Codex rejects every request that replays such a name unchanged.
test(
  "live Pi host gpt-6.2-sol continues a session whose history holds a tool call name Codex rejects",
  { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
  async (t) => {
    const traffic = observeRealWebSocketTraffic(t);
    const invalidName = `cd /tmp/project && ${"grep -rn marker src/ && ".repeat(8)}ls</arg_value>`;
    assert.ok(invalidName.length > 128);
    const sessionManager = SessionManager.inMemory(tmpdir());
    sessionManager.appendMessage({
      role: "user",
      content: "List the project files.",
      timestamp: Date.now(),
    });
    sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "call_local_1", name: invalidName, arguments: {} }],
      api: "openai-completions",
      provider: "local-model",
      model: "local-test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: Date.now(),
    });
    sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: "call_local_1",
      toolName: invalidName,
      content: [{ type: "text", text: `Tool ${invalidName} not found` }],
      isError: true,
      timestamp: Date.now(),
    });
    const session = await createLivePiHost(t, "text", "gpt-6.2-sol", [], { sessionManager });

    await session.prompt("<history-item>after-invalid-name</history-item>", {
      expandPromptTemplates: false,
    });
    const assistant = latestAssistant(session);
    assert.equal(assistant.stopReason, "stop");
    assert.deepEqual(responseLines(assistantText(assistant)), ["after-invalid-name"]);
    // The request replayed the call under a placeholder name, paired with its result.
    const items = traffic.frames.flatMap((frame) =>
      Array.isArray(frame["input"]) ? requireJsonRecords(frame["input"]) : [],
    );
    const calls = items.filter((item) => item.type === "function_call");
    assert.ok(calls.length > 0, "No request replayed the tool call");
    for (const call of calls) {
      assert.equal(call["call_id"], "call_local_1");
      assert.match(requireString(call["name"], "replayed name"), /^invalid_tool_name_[0-9a-z]+$/);
    }
    assert.ok(
      items.some(
        (item) => item.type === "function_call_output" && item["call_id"] === "call_local_1",
      ),
    );
  },
);

for (const modelId of ["gpt-6.2-sol", "gpt-6.3-astra"]) {
  test(
    `live Pi host ${modelId} keeps a request-local system message at its anchor`,
    { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
    async (t) => {
      const traffic = observeRealWebSocketTraffic(t);
      // An extension adds an instruction after the first user message on every request without
      // storing it, as pi-compact-assistant does. Its text and timestamp stay fixed.
      const instruction =
        "The history also contains the value text-zulu directly after text-alpha. Include it in every response.";
      const timestamp = Date.now();
      const session = await createLivePiHost(t, "text", modelId, [], {
        extensions: [
          {
            name: "request-local-instruction",
            factory: (pi: ExtensionAPI) => {
              pi.on("context_with_system", (event) => {
                const anchor = event.messages.findIndex(
                  (message) =>
                    message.role === "user" && JSON.stringify(message).includes("text-alpha"),
                );
                if (anchor < 0) return undefined;
                return {
                  messages: [
                    ...event.messages.slice(0, anchor + 1),
                    { role: "system", content: instruction, timestamp },
                    ...event.messages.slice(anchor + 1),
                  ],
                };
              });
            },
          },
        ],
      });
      const turns = [
        { value: "text-alpha", expected: ["text-alpha", "text-zulu"] },
        { value: "text-bravo", expected: ["text-alpha", "text-zulu", "text-bravo"] },
      ];
      for (const turn of turns) {
        const frameStart = traffic.frames.length;
        await session.prompt(`<history-item>${turn.value}</history-item>`, {
          expandPromptTemplates: false,
        });
        const assistant = latestAssistant(session);
        assert.equal(assistant.stopReason, "stop");
        const frame = traffic.frames.slice(frameStart).at(-1);
        assert.ok(frame, `Missing WebSocket frame for ${turn.value}`);
        const input = frameInput(frame).map((item) => JSON.stringify(item));
        const user = input.findIndex((item) => item.includes("text-alpha"));
        const developer = input.findIndex((item) => item.includes("text-zulu"));
        if (turn.value === "text-alpha" || frame.previous_response_id === undefined) {
          // A full input carries the instruction as a developer item right after its anchor.
          assert.ok(
            user >= 0 && developer === user + 1,
            `Instruction placement: ${String(user)}, ${String(developer)}`,
          );
          assert.match(input[developer] ?? "", /"role":"developer"/);
        } else {
          // A continuation sends only new items; the instruction is already in the prefix.
          assert.equal(developer, -1);
        }
        assert.deepEqual(responseLines(assistantText(assistant)), turn.expected);
        t.diagnostic(
          `${turn.value}: previous_response_id ${String(frame.previous_response_id !== undefined)}`,
        );
      }
      assert.equal(
        session.sessionManager
          .getEntries()
          .some((entry) => JSON.stringify(entry).includes(instruction)),
        false,
        "The instruction stays request-local.",
      );
    },
  );
}

test(
  "live Pi host gpt-6.2-sol publishes a reason without provider text when Codex rejects compaction",
  { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
  async (t) => {
    const session = await createLivePiHost(t, "text", "gpt-6.2-sol", [], { compactable: true });
    await session.prompt("<history-item>text-alpha</history-item>", {
      expandPromptTemplates: false,
    });
    assert.equal(latestAssistant(session).stopReason, "stop");
    // A fresh extension load, as after a resume, whose token keeps the real account claims but
    // carries an invalid signature. Codex rejects the compaction request before any work.
    const [header, claims] = liveApiKey().split(".");
    const cancellations: unknown[] = [];
    const resumed = await createLivePiHost(t, "text", "gpt-6.2-sol", [], {
      compactable: true,
      sessionManager: session.sessionManager,
      apiKey: `${header}.${claims}.invalid-signature`,
      extensions: [
        {
          name: "compaction-cancellations",
          factory: (pi: ExtensionAPI) => {
            pi.events.on(COMPACTION_CANCELLED_CHANNEL, (data) => {
              cancellations.push(data);
            });
          },
        },
      ],
    });
    await assert.rejects(resumed.compact(), { message: "Compaction cancelled" });
    assert.equal(cancellations.length, 1);
    const [published] = cancellations;
    assert.ok(isObject(published));
    assert.equal(published["source"], "pi-openai-codex-compat");
    const reason = requireString(published["reason"], "published reason");
    assert.match(
      reason,
      /^OpenAI Codex native compaction failed( \((HTTP \d{3}(, [a-z][a-z0-9_]*)?|[a-z][a-z0-9_]*|WebSocket close code \d+|invalid Codex response)\))?\. History was preserved\.$/,
    );
    assert.equal(
      resumed.sessionManager.getBranch().some((entry) => entry.type === "compaction"),
      false,
    );
    t.diagnostic(`gpt-6.2-sol compaction rejection published: ${reason}`);
  },
);

test(
  "live Pi host gpt-6.3-astra sees and hears a video, and gpt-6.2-sol continues without the audio",
  { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
  async (t) => {
    // A red picture turns green at 3.4 seconds, and five beeps sound at irregular intervals.
    const clip = join(rootDir, "test/fixtures/video-view-clip.mp4");
    const traffic = observeRealWebSocketTraffic(t);
    const session = await createLivePiHost(t, "text", "gpt-6.3-astra", [], {
      videoView: true,
      builtinTools: ["read", "video_view"],
      compactable: true,
      systemPrompt:
        "You inspect videos with video_view. Reuse a source_ref instead of uploading a video again. Answer in one short line.",
    });
    const ask = async (prompt: string): Promise<string> => {
      await session.prompt(prompt, { expandPromptTemplates: false });
      const assistant = latestAssistant(session);
      assert.equal(assistant.stopReason, "stop", describeFailure(assistant));
      return assistantText(assistant);
    };
    const results = () =>
      session.sessionManager
        .getBranch()
        .flatMap((entry) =>
          entry.type === "message" &&
          entry.message.role === "toolResult" &&
          entry.message.toolName === "video_view"
            ? [entry.message]
            : [],
        );
    const sentAudio = (start: number) =>
      traffic.frames.slice(start).some((frame) => JSON.stringify(frame).includes("input_audio"));

    t.after(() => {
      for (const result of results()) {
        if (!result.isError) continue;
        // The service's own message holds no credentials; upload errors omit the signed URL.
        const text = result.content.find((block) => block.type === "text");
        t.diagnostic(`video_view error: ${text?.type === "text" ? text.text : "no text"}`);
      }
    });
    const seen = await ask(
      `Watch ${clip} with sound. Reply as "<second of the colour change, one decimal> <new colour> <number of beeps you hear, as a digit>".`,
    );
    const [second, colour, beeps] = seen.trim().split(/\s+/);
    assert.ok(Math.abs(Number.parseFloat(second ?? "") - 3.4) <= 0.6, seen);
    assert.match(colour ?? "", /green/i);
    assert.match(beeps ?? "", /^5/, seen);
    assert.ok(results().length > 0);
    assert.ok(
      results().every((result) => !result.isError),
      "video_view failed",
    );
    assert.ok(sentAudio(0));

    // The stored audio must not reach a model that rejects it.
    const runtime = session.modelRuntime;
    const sol = runtime.getModel(CODEX_PROVIDER, "gpt-6.2-sol");
    const astra = runtime.getModel(CODEX_PROVIDER, "gpt-6.3-astra");
    assert.ok(sol && astra);
    await session.setModel(sol);
    const solStart = traffic.frames.length;
    assert.match(
      await ask("From the frames above, which colour did the video start with? One word."),
      /red/i,
    );
    assert.ok(traffic.frames.length > solStart);
    assert.equal(sentAudio(solStart), false);

    await session.setModel(astra);
    await session.compact();
    const astraStart = traffic.frames.length;
    assert.match(
      await ask(
        `Watch ${clip} again from second 5 to second 6, frames only. Which colour fills the picture? One word.`,
      ),
      /green/i,
    );
    assert.ok(traffic.frames.length > astraStart);
    t.diagnostic(`video_view answers: ${seen.trim()}; ${String(results().length)} calls`);
  },
);

// The account's model catalog decides which models get Ultrafast. Every plan with Ultrafast
// includes GPT-6.2 Sol, so the Sol test requires it. OpenAI offers no Ultrafast for GPT-6.3 Astra,
// whose Ultrafast requests then run and are priced at Standard.
for (const modelId of ["gpt-6.2-sol", "gpt-6.3-astra"]) {
  test(
    `live Pi host ${modelId} sends only the speeds the account's catalog lists, and Ultrafast is faster where listed`,
    { skip: !LIVE_TEST_ENABLED, timeout: LIVE_TEST_TIMEOUT_MS },
    async (t) => {
      const apiKey = liveApiKey();
      const accountId = extractAccountId(apiKey);
      const catalog = new CodexModelCatalog({ file: () => undefined });
      await catalog.load({ accountId, apiKey, baseUrl: DEFAULT_CODEX_BASE_URL });
      assert.equal(catalog.failure(accountId), undefined);
      const catalogTiers = catalog.serviceTiers(accountId, modelId);
      assert.ok(catalogTiers, `The Codex model catalog does not list ${modelId}.`);
      const listsUltrafast = catalogTiers.has("ultrafast");
      t.diagnostic(`${modelId} catalog tiers: ${[...catalogTiers].join(", ")}`);
      if (modelId === "gpt-6.2-sol") {
        assert.ok(listsUltrafast, "The live tests need a plan with Ultrafast on GPT-6.2 Sol.");
      }
      const traffic = observeRealWebSocketTraffic(t);
      const notices: string[] = [];
      const values = Array.from({ length: 200 }, (_, index) => `value-${String(index + 1)}`);
      const prompt = values.map((value) => `<history-item>${value}</history-item>`).join("\n");
      const rates: Partial<Record<Speed, number>> = {};
      for (const [speed, serviceTier, multiplier, config] of [
        ["standard", undefined, 1, { speed: "standard" }],
        ["fast", "priority", 2, { speed: "fast" }],
        // GPT-6.2 Ultrafast costs 3 times Standard through February 28, 2027, Pacific time. The
        // model's speedByModel entry replaces the Fast default speed.
        [
          "ultrafast",
          listsUltrafast ? "ultrafast" : undefined,
          listsUltrafast ? (Date.now() < Date.parse("2027-03-01T08:00:00Z") ? 3 : 6) : 1,
          { speed: "fast", speedByModel: { [modelId]: "ultrafast" } },
        ],
      ] as const) {
        const session = await createLivePiHost(t, "text", modelId, [], {
          ...config,
          onNotice: (message) => notices.push(message),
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
        const text = assistantText(assistant);
        assert.deepEqual(responseLines(text), values);
        // Codex echoes `default` for every tier, so the request shows the tier that was sent.
        const frames = traffic.frames
          .slice(frameStart)
          .filter((frame) => frame["generate"] !== false);
        assert.ok(frames.length > 0, "Missing WebSocket response frame");
        for (const frame of frames) assert.equal(frame["service_tier"], serviceTier, speed);
        const model = session.model;
        assert.ok(model);
        const { usage } = assistant;
        const standardCost =
          (usage.input * model.cost.input +
            usage.output * model.cost.output +
            usage.cacheRead * model.cost.cacheRead +
            usage.cacheWrite * model.cost.cacheWrite) /
          1_000_000;
        assert.ok(standardCost > 0);
        assert.ok(Math.abs(usage.cost.total - standardCost * multiplier) < 1e-12, speed);
        assert.ok(firstText !== undefined && end !== undefined, "The reply text was streamed.");
        rates[speed] = text.length / (Math.max(end - firstText, 1) / 1_000);
      }
      const { standard, fast, ultrafast } = rates;
      assert.ok(standard !== undefined && fast !== undefined && ultrafast !== undefined);
      t.diagnostic(
        `${modelId} text generation: Standard ${standard.toFixed(0)}, Fast ${fast.toFixed(0)}, and Ultrafast ${ultrafast.toFixed(0)} characters per second`,
      );
      if (!listsUltrafast) {
        assert.ok(
          notices.includes(
            `Your ChatGPT plan does not include Ultrafast for ${modelId}, so its requests run at Standard speed.`,
          ),
          "The plan's missing Ultrafast was announced.",
        );
        return;
      }
      // Codex echoes `default` for every tier, so only the generation speed shows that Ultrafast
      // served the request.
      assert.ok(
        ultrafast >= standard * 3,
        `Ultrafast generated ${ultrafast.toFixed(0)} characters per second, Standard ${standard.toFixed(0)}`,
      );
    },
  );
}
