import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  isObject,
  requireJsonRecord,
  requireJsonRecords,
  type JsonRecord,
} from "../extensions/openai-codex-compat/codex-protocol.ts";
import { compatRoute } from "../extensions/openai-codex-compat/compat-route.ts";
import {
  closeOpenAICodexWebSocketSessions,
  CodexTransport,
  requestCodexJson,
} from "../extensions/openai-codex-compat/codex-transport.ts";
import { DEFAULT_CONFIG } from "../extensions/openai-codex-compat/config.ts";
import registerImageGeneration, {
  type ImageGenerationTool,
} from "../extensions/openai-codex-compat/image-generation.ts";
import { applyCodexRequestOptions } from "../extensions/openai-codex-compat/request-options.ts";
import type { CodexToolExecutionContext } from "../extensions/openai-codex-compat/tool-definition-contract.ts";
import { isString } from "../extensions/openai-codex-compat/value-contracts.ts";
import registerWebRun, { type WebRunTool } from "../extensions/openai-codex-compat/web-run.ts";
import { convertResponsesMessages } from "../extensions/openai-codex-compat/vendor/pi-ai/openai-responses-serialization.ts";
import {
  accessToken,
  codexModel,
  createHarness,
  textEvents,
  userEntry,
} from "./codex-provider/codex-provider-harness.ts";
import { platformModel, routeRegistry } from "./support/route-registry.ts";

const API_KEY = "sk-test-platform";
const GENERATED_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

type ObservedSocket = { url: string; headers: Record<string, string>; frames: JsonRecord[] };

/** A WebSocket runtime that records each connection and answers every frame with `respond`. */
function installWebSocket(
  t: TestContext,
  respond: (frame: JsonRecord) => JsonRecord[],
): ObservedSocket[] {
  const sockets: ObservedSocket[] = [];
  const previous = globalThis.WebSocket;
  class ObservedWebSocket {
    readyState = 1;
    private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
    private readonly observed: ObservedSocket;

    constructor(url: string, init?: { headers?: Record<string, string> }) {
      this.observed = { url, headers: { ...init?.headers }, frames: [] };
      sockets.push(this.observed);
      queueMicrotask(() => this.emit("open", {}));
    }

    addEventListener(type: string, listener: (event: unknown) => void): void {
      const listeners = this.listeners.get(type) ?? new Set();
      listeners.add(listener);
      this.listeners.set(type, listeners);
    }

    removeEventListener(type: string, listener: (event: unknown) => void): void {
      this.listeners.get(type)?.delete(listener);
    }

    send(data: string): void {
      const frame = requireJsonRecord(JSON.parse(data));
      this.observed.frames.push(frame);
      for (const event of respond(frame)) {
        queueMicrotask(() => this.emit("message", { data: JSON.stringify(event) }));
      }
    }

    close(): void {
      this.readyState = 3;
    }

    private emit(type: string, event: unknown): void {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
  }
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: ObservedWebSocket });
  t.after(() => {
    closeOpenAICodexWebSocketSessions();
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: previous });
  });
  return sockets;
}

function completedEvents(responseId: string): JsonRecord[] {
  return [
    { type: "response.created", response: { id: responseId } },
    { type: "response.completed", response: { id: responseId, status: "completed" } },
  ];
}

async function drain(events: AsyncIterable<JsonRecord>): Promise<JsonRecord[]> {
  const result: JsonRecord[] = [];
  for await (const event of events) result.push(event);
  return result;
}

const CODEX_ONLY_HEADERS = [
  "chatgpt-account-id",
  "originator",
  "openai-beta",
  "thread-id",
  "x-codex-window-id",
  "x-codex-turn-metadata",
  "x-codex-routing-hint",
  "x-codex-turn-state",
  "x-openai-internal-codex-responses-lite",
];

test("supports openai-codex models and API-key openai models that Codex also serves", () => {
  const registry = routeRegistry({ codexModelIds: ["gpt-6.2-sol"] });
  assert.equal(compatRoute(codexModel("gpt-6.2-sol"), registry), "codex");
  assert.equal(compatRoute(platformModel("gpt-6.2-sol"), registry), "platform");
  // Codex does not serve the model, so Pi's own adapter keeps it.
  assert.equal(compatRoute(platformModel("gpt-4o"), registry), undefined);
  assert.equal(
    compatRoute({ ...platformModel("gpt-6.2-sol"), api: "openai-completions" }, registry),
    undefined,
  );
  // Sign in with ChatGPT stays with Pi's adapter.
  assert.equal(
    compatRoute(
      platformModel("gpt-6.2-sol"),
      routeRegistry({ codexModelIds: ["gpt-6.2-sol"], oauth: true }),
    ),
    undefined,
  );
  assert.equal(compatRoute(undefined, registry), undefined);
});

test("serves API-key requests for Codex-served openai models and leaves the rest to Pi's adapter", async () => {
  const user = userEntry("user-1", "hello");
  const harness = createHarness([user]);
  const handled: Array<{ provider: string; apiKey: string | undefined }> = [];
  harness.runtime.transport.request = async function* (model, _body, options) {
    handled.push({ provider: model.provider, apiKey: options.apiKey });
    yield* textEvents("ok");
  };
  const delegated: Array<[string, string, string | undefined]> = [];
  const finished = () => {
    const stream = createAssistantMessageEventStream();
    stream.end();
    return stream;
  };
  const base = {
    ...openaiProvider(),
    stream: (model: Model<Api>, _context: unknown, options?: { apiKey?: string }) => {
      delegated.push(["stream", model.id, options?.apiKey]);
      return finished();
    },
    streamSimple: (model: Model<Api>, _context: unknown, options?: { apiKey?: string }) => {
      delegated.push(["streamSimple", model.id, options?.apiKey]);
      return finished();
    },
  };
  const provider = harness.runtime.createPlatformProvider(
    base,
    routeRegistry({ codexModelIds: ["gpt-6.2-sol"] }),
  );
  const context = normalizeContext({ messages: [user.message] });

  const message = await provider
    .streamSimple(platformModel("gpt-6.2-sol"), context, {
      apiKey: API_KEY,
      sessionId: "session-1",
      transport: "sse",
    })
    .result();
  assert.equal(message.stopReason, "stop", message.errorMessage);
  assert.equal(message.api, "openai-responses");
  assert.equal(message.provider, "openai");
  assert.deepEqual(handled, [{ provider: "openai", apiKey: API_KEY }]);

  provider.streamSimple(platformModel("gpt-6.2-sol"), context, { apiKey: "chatgpt-access-token" });
  provider.stream(platformModel("gpt-4o"), context, { apiKey: API_KEY });
  assert.deepEqual(delegated, [
    ["streamSimple", "gpt-6.2-sol", "chatgpt-access-token"],
    ["stream", "gpt-4o", API_KEY],
  ]);
  assert.equal(handled.length, 1);
  // Pi's authentication stays with the provider.
  assert.equal(provider.auth, base.auth);
  assert.equal(provider.id, "openai");
});

test("builds OpenAI API requests without Codex metadata or Responses Lite", async () => {
  const user = userEntry("user-1", "hello");
  const harness = createHarness([user], { ...DEFAULT_CONFIG, responsesLite: true });
  const requests: Array<{ body: JsonRecord; accountId: string | undefined }> = [];
  harness.runtime.transport.request = async function* (_model, body, options) {
    requests.push({ body: structuredClone(requireJsonRecord(body)), accountId: options.accountId });
    yield* textEvents("ok");
  };
  const turn = (cacheRetention?: "none" | "short" | "long") =>
    harness.runtime
      .stream(
        platformModel("gpt-6.2-sol"),
        { messages: [{ role: "system", content: "Be brief.", timestamp: 0 }, user.message] },
        {
          apiKey: API_KEY,
          sessionId: "session-1",
          transport: "sse",
          ...(cacheRetention ? { cacheRetention } : {}),
        },
      )
      .result();

  const message = await turn();
  assert.equal(message.stopReason, "stop", message.errorMessage);
  const first = requests[0];
  assert.ok(first);
  assert.match(first.accountId ?? "", /^api-key:[0-9a-f]{16}$/);
  assert.equal(first.accountId?.includes(API_KEY), false);
  const { body } = first;
  assert.equal(Object.hasOwn(body, "client_metadata"), false);
  assert.equal(Object.hasOwn(body, "instructions"), false);
  assert.equal(body["parallel_tool_calls"], true);
  assert.equal(body["prompt_cache_key"], "session-1");
  assert.equal(Object.hasOwn(body, "prompt_cache_options"), false);
  const input = requireJsonRecords(body["input"]);
  assert.deepEqual(input[0], {
    type: "message",
    role: "developer",
    content: [{ type: "input_text", text: "Be brief." }],
  });
  assert.equal(
    input.some((item) => item["type"] === "additional_tools"),
    false,
  );

  // Pi AI's `openai` adapter maps the cache retention setting to `prompt_cache_options`.
  await turn("none");
  assert.deepEqual(requests[1]?.body["prompt_cache_options"], { mode: "explicit" });
  assert.equal(Object.hasOwn(requests[1]?.body ?? {}, "prompt_cache_key"), false);
  await turn("long");
  assert.deepEqual(requests[2]?.body["prompt_cache_options"], { ttl: "30m" });
});

test("sends Fast on every OpenAI API model and Ultrafast only where the API offers it", async (t) => {
  // Ultrafast costs 3 times Standard for GPT-6.2 through February 28, 2027, Pacific time.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-05T12:00:00Z") });
  const user = userEntry("user-1", "hello");
  const harness = createHarness([user]);
  const requests: JsonRecord[] = [];
  let servedTier: string | undefined;
  harness.runtime.transport.request = async function* (_model, body) {
    requests.push(structuredClone(requireJsonRecord(body)));
    const events = textEvents("ok");
    const response = events.at(-1)?.["response"];
    if (isObject(response) && servedTier) response["service_tier"] = servedTier;
    yield* events;
  };
  const turn = (modelId: string, serviceTier: "priority" | "ultrafast", served?: string) => {
    servedTier = served;
    return harness.runtime
      .stream(
        platformModel(modelId),
        { messages: [user.message] },
        { apiKey: API_KEY, sessionId: "session-1", transport: "sse", serviceTier },
      )
      .result();
  };
  // 10 input tokens at $1 and 5 output tokens at $2 per million cost $0.00002 at Standard.
  const cost = (multiplier: number) => 0.00002 * multiplier;

  // The OpenAI API reports Fast as `fast`, and a Fast request served at Standard as `default`.
  let message = await turn("gpt-6-luna", "priority", "fast");
  assert.equal(requests[0]?.["service_tier"], "priority");
  assert.ok(Math.abs(message.usage.cost.total - cost(2)) < 1e-12);
  message = await turn("gpt-6-luna", "priority", "default");
  assert.ok(Math.abs(message.usage.cost.total - cost(1)) < 1e-12);

  message = await turn("gpt-6.2-sol", "ultrafast", "ultrafast");
  assert.equal(requests[2]?.["service_tier"], "ultrafast");
  assert.ok(Math.abs(message.usage.cost.total - cost(3)) < 1e-12);

  // Other models reject Ultrafast, so their requests run at Standard after one notice.
  message = await turn("gpt-6-luna", "ultrafast");
  assert.equal(Object.hasOwn(requests[3] ?? {}, "service_tier"), false);
  assert.ok(Math.abs(message.usage.cost.total - cost(1)) < 1e-12);
  await turn("gpt-6-luna", "ultrafast");
  assert.deepEqual(harness.notices, [
    "The OpenAI API does not offer Ultrafast for gpt-6-luna, so its requests run at Standard speed.",
  ]);
});

test("connects to the OpenAI API WebSocket with the API key and no Codex headers", async (t) => {
  const sockets = installWebSocket(t, () => completedEvents("resp_1"));
  await drain(
    new CodexTransport().request(
      platformModel("gpt-6.2-sol"),
      { model: "gpt-6.2-sol", input: [], stream: true },
      { apiKey: API_KEY, sessionId: "session-1", transport: "websocket" },
    ),
  );
  const socket = sockets[0];
  assert.ok(socket);
  assert.equal(socket.url, "wss://api.openai.com/v1/responses");
  const headers = new Headers(socket.headers);
  assert.equal(headers.get("authorization"), `Bearer ${API_KEY}`);
  assert.equal(headers.get("session-id"), "session-1");
  assert.equal(headers.get("x-client-request-id"), "session-1");
  for (const name of CODEX_ONLY_HEADERS) assert.equal(headers.get(name), null, name);
  assert.equal(socket.frames[0]?.["type"], "response.create");
  assert.equal(Object.hasOwn(socket.frames[0] ?? {}, "client_metadata"), false);
});

test("streams OpenAI API SSE and JSON requests to api.openai.com", async () => {
  const requests: Array<{ url: string; headers: Headers }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    requests.push({
      url: isString(input) ? input : input instanceof URL ? input.href : input.url,
      headers: new Headers(init?.headers),
    });
    if (requests.length === 1) {
      const body = completedEvents("resp_sse")
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join("");
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };
  const events = await drain(
    new CodexTransport().request(
      platformModel("gpt-6.2-sol"),
      { model: "gpt-6.2-sol", input: [], stream: true },
      { apiKey: API_KEY, sessionId: "session-1", transport: "sse", fetch },
    ),
  );
  assert.equal(events.at(-1)?.["type"], "response.completed");
  await requestCodexJson(
    platformModel("gpt-6.2-sol"),
    "images/generations",
    {},
    { apiKey: API_KEY, fetch },
  );

  const [sse, json] = requests;
  assert.equal(sse?.url, "https://api.openai.com/v1/responses");
  assert.equal(sse?.headers.get("accept"), "text/event-stream");
  assert.equal(sse?.headers.get("authorization"), `Bearer ${API_KEY}`);
  assert.equal(sse?.headers.get("session-id"), "session-1");
  assert.equal(json?.url, "https://api.openai.com/v1/images/generations");
  assert.equal(json?.headers.get("authorization"), `Bearer ${API_KEY}`);
  for (const request of [sse, json]) {
    for (const name of CODEX_ONLY_HEADERS) assert.equal(request?.headers.get(name), null, name);
  }
  await assert.rejects(
    requestCodexJson(
      platformModel("gpt-6.2-sol"),
      "images/generations",
      {},
      {
        apiKey: "chatgpt-access-token",
        fetch,
      },
    ),
    { message: "The OpenAI API route requires an OpenAI API key." },
  );
});

test("opens a new OpenAI API connection for a request that adds a hosted tool", async (t) => {
  // An OpenAI API connection that answered a client tool call without `web_search` rejects every
  // later request on it that declares `web_search`. A new connection accepts the request.
  let responses = 0;
  const sockets = installWebSocket(t, () => completedEvents(`resp_${String(++responses)}`));
  const transport = new CodexTransport();
  const functionTool = { type: "function", name: "exec_command", parameters: {} };
  const send = (model: Model<Api>, apiKey: string, tools: JsonRecord[]) =>
    drain(
      transport.request(
        model,
        { model: model.id, input: [], tools },
        { apiKey, sessionId: `session-${model.provider}`, transport: "websocket" },
      ),
    );

  const platform = platformModel("gpt-6.2-sol");
  await send(platform, API_KEY, [functionTool]);
  await send(platform, API_KEY, [functionTool, { type: "web_search" }]);
  assert.equal(sockets.length, 2);
  // The connection that carried `web_search` keeps serving requests with or without it.
  await send(platform, API_KEY, [functionTool]);
  await send(platform, API_KEY, [functionTool, { type: "web_search" }]);
  assert.equal(sockets.length, 2);

  // Codex requests keep their connection.
  const codex = codexModel("gpt-6.2-sol");
  await send(codex, accessToken(), [functionTool]);
  await send(codex, accessToken(), [functionTool, { type: "web_search" }]);
  assert.equal(sockets.length, 3);
});

test("omits the indexed web search flag, which the OpenAI API rejects", () => {
  const options = { modelId: "gpt-6.2-sol", supportsImageSearch: false };
  const config = { ...DEFAULT_CONFIG, webSearch: "indexed" as const };
  const tool = (route: "codex" | "platform") =>
    requireJsonRecords(
      applyCodexRequestOptions({ tools: [] }, config, { ...options, route }).tools,
    );
  assert.deepEqual(tool("platform"), [{ type: "web_search", external_web_access: true }]);
  assert.deepEqual(tool("codex"), [
    { type: "web_search", external_web_access: true, indexed_web_access: true },
  ]);
});

test("runs image_gen.imagegen and web.run through the OpenAI API with the API key", async () => {
  let imageTool: ImageGenerationTool | undefined;
  let webTool: WebRunTool | undefined;
  const requests: Array<{ provider: string; path: string; apiKey: string; extra: unknown }> = [];
  const imageBodies: JsonRecord[] = [];
  const requestJson = async (
    model: Model<Api>,
    path: string,
    body: JsonRecord,
    options: { apiKey: string; extraHeaders?: Record<string, string> },
  ) => {
    if (path === "images/generations") imageBodies.push(body);
    requests.push({
      provider: model.provider,
      path,
      apiKey: options.apiKey,
      extra: options.extraHeaders,
    });
    return path === "alpha/search"
      ? { output: "Canberra", encrypted_output: "opaque" }
      : { data: [{ b64_json: GENERATED_PNG }] };
  };
  registerImageGeneration(
    {
      getAllTools: () => [],
      registerTool(tool) {
        imageTool = tool;
      },
    },
    () => DEFAULT_CONFIG,
    undefined,
    requestJson,
  );
  registerWebRun(
    {
      getAllTools: () => [],
      registerTool(tool) {
        webTool = tool;
      },
    },
    () => DEFAULT_CONFIG,
    undefined,
    requestJson,
  );
  assert.ok(imageTool && webTool);
  const context = (oauth: boolean) =>
    ({
      cwd: process.cwd(),
      isProjectTrusted: () => true,
      model: platformModel("gpt-6.2-sol"),
      sessionManager: { getSessionId: () => "session-1", getBranch: () => [] },
      modelRegistry: {
        ...routeRegistry({ codexModelIds: ["gpt-6.2-sol"], oauth }),
        getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: API_KEY }),
      },
    }) satisfies CodexToolExecutionContext;

  await imageTool.execute(
    "call-1|fc_1",
    { prompt: "A red cube." },
    undefined,
    undefined,
    context(false),
  );
  await webTool.execute(
    "call-2|fc_2",
    { search_query: [{ q: "capital of Australia" }] },
    undefined,
    undefined,
    context(false),
  );
  // The OpenAI API rejects a transparent background for gpt-image-2.
  const imageModels: unknown[] = [];
  for (const transparent of [undefined, false, true]) {
    await imageTool.execute(
      "call-4|fc_4",
      {
        prompt: "A red cube.",
        ...(transparent === undefined ? {} : { transparent_background: transparent }),
      },
      undefined,
      undefined,
      context(false),
    );
    imageModels.push(imageBodies.at(-1)?.["model"]);
  }
  assert.deepEqual(imageModels, ["gpt-image-2", "gpt-image-2", "gpt-image-2.5-sunburst"]);
  requests.splice(2);
  // The image turn id header is a Codex backend header.
  assert.deepEqual(requests, [
    { provider: "openai", path: "images/generations", apiKey: API_KEY, extra: undefined },
    { provider: "openai", path: "alpha/search", apiKey: API_KEY, extra: undefined },
  ]);
  await assert.rejects(
    webTool.execute(
      "call-3|fc_3",
      { search_query: [{ q: "x" }] },
      undefined,
      undefined,
      context(true),
    ),
    /web\.run is available only with an OpenAI Codex model or an OpenAI API model/,
  );
});

test("replays stored native items only to the provider that answered", () => {
  const native = [{ type: "message", role: "assistant", id: "msg_native", content: [] }];
  const reply = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "canonical" }],
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: "gpt-6.2-sol",
    responseId: "resp_1",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: 0,
  };
  const items = (model: Model<Api>) =>
    JSON.stringify(
      convertResponsesMessages(model, { messages: [reply] }, new Set(["openai", "openai-codex"]), {
        nativeAssistantItems: new Map([["resp_1", native]]),
      }),
    );
  assert.match(items(codexModel("gpt-6.2-sol")), /msg_native/);
  assert.doesNotMatch(items(platformModel("gpt-6.2-sol")), /msg_native/);
  assert.match(items(platformModel("gpt-6.2-sol")), /canonical/);
});
