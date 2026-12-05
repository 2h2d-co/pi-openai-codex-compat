import {
  isJsonValue,
  isObject,
  requireJsonRecord,
  requireJsonRecords,
  type JsonRecord,
  type JsonValue,
} from "../extensions/openai-codex-compat/codex-protocol.ts";
import { isString, requireString } from "../extensions/openai-codex-compat/value-contracts.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  createReadTool,
  type ExtensionAPI,
  type SessionEntry,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
  toToolDeclaration,
  type Api,
  type Model,
  type ProviderHeaders,
  type Tool,
} from "@earendil-works/pi-ai";
import {
  CHECKPOINT_ENTRY_TYPE,
  parseCheckpoint,
  requestTools,
} from "../extensions/openai-codex-compat/compaction-checkpoint.ts";
import { CodexProviderRuntime } from "../extensions/openai-codex-compat/codex-provider.ts";
import type { CodexProviderRuntimeApi } from "../extensions/openai-codex-compat/codex-provider/codex-provider-runtime.ts";
import {
  latestRequestTools,
  REQUEST_TOOLS_ENTRY_TYPE,
  requestToolsChanged,
  requestToolsData,
} from "../extensions/openai-codex-compat/request-tools-entry.ts";
import { DEFAULT_CONFIG } from "../extensions/openai-codex-compat/config.ts";
import { CODEX_TURN_METADATA_HEADER } from "../extensions/openai-codex-compat/codex-metadata.ts";
import {
  nativeResponseData,
  NATIVE_RESPONSE_ENTRY_TYPE,
} from "../extensions/openai-codex-compat/native-history.ts";
import registerRemoteCompaction, {
  COMPACTION_CANCELLED_CHANNEL,
  cancellationReason,
  remoteCompactionApi,
  type RemoteCompactionApi,
  type RemoteCompactionContext,
  type RemoteCompactionContextHandler,
  type RemoteCompactionHeadersHandler,
  type RemoteCompactionHookHandler,
  type RemoteCompactionLifecycleHandler,
} from "../extensions/openai-codex-compat/remote-compaction.ts";
import {
  CodexApiError,
  CodexProtocolError,
  WebSocketCloseError,
  codexHttpError,
} from "../extensions/openai-codex-compat/codex-transport/codex-transport-errors.ts";
import type { ResponsesOutputMessageItem } from "../extensions/openai-codex-compat/responses-item-schema.ts";
import { assistantEntry, REPORT_TOOL } from "./codex-provider/codex-provider-harness.ts";
import { allTiersCatalog } from "./support/model-catalog.ts";
import { withPromptAsInstructions } from "./support/wire-prompt.ts";
import { platformModel, routeRegistry } from "./support/route-registry.ts";
import type { RouteRegistry } from "../extensions/openai-codex-compat/compat-route.ts";

interface TestCompactionResult {
  compaction: {
    details: JsonRecord;
    usage?: JsonValue;
  };
}

interface TestContextResult {
  messages: Array<{ role: string }>;
}

function requireCompactionResult(value: unknown): TestCompactionResult {
  if (!isObject(value) || !isObject(value["compaction"])) {
    throw new Error("Expected a compaction result.");
  }
  const details = requireJsonRecord(value["compaction"]["details"], "compaction details");
  const result: TestCompactionResult = { compaction: { details } };
  const usage = value["compaction"]["usage"];
  if (isJsonValue(usage)) result.compaction.usage = usage;
  return result;
}

function requireContextResult(value: unknown): TestContextResult {
  if (!isObject(value) || !Array.isArray(value["messages"])) {
    throw new Error("Expected a context result.");
  }
  const messages = value["messages"].flatMap((message) =>
    isObject(message) && isString(message.role) ? [{ role: message.role }] : [],
  );
  if (messages.length !== value["messages"].length) {
    throw new Error("Expected context messages with string roles.");
  }
  return { messages };
}

function codexModel(): Model<Api> {
  return {
    id: "gpt-test",
    name: "GPT Test",
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api",
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
    contextWindow: 100_000,
    maxTokens: 10_000,
    compat: { supportsOpenAIGrammarTools: true },
  } satisfies Model<Api>;
}

function userEntry(id: string, text: string, parentId: string | null = null): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
  } satisfies SessionEntry;
}

function compactionEvents(encryptedContent = "opaque-state"): JsonRecord[] {
  return [
    {
      type: "response.output_item.done",
      item: { type: "compaction", id: "cmp_1", encrypted_content: encryptedContent },
    },
    {
      type: "response.completed",
      response: {
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      },
    },
  ];
}

function accessToken(): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: "account-1" },
    }),
  ).toString("base64url");
  return `${header}.${claims}.signature`;
}

class RemoteCompactionTestApi implements RemoteCompactionApi, CodexProviderRuntimeApi {
  beforeProviderHeaders: RemoteCompactionHeadersHandler | undefined;
  context: RemoteCompactionContextHandler | undefined;
  sessionBeforeCompact: RemoteCompactionHookHandler | undefined;
  sessionShutdown: RemoteCompactionLifecycleHandler | undefined;
  sessionStart: RemoteCompactionLifecycleHandler | undefined;

  activeTools: string[] = [];
  cancellations: string[] = [];

  publishCancellation(reason: string): void {
    this.cancellations.push(reason);
  }

  appendEntry(): void {}
  getActiveTools(): string[] {
    return this.activeTools;
  }
  getAllTools(): ToolInfo[] {
    return [];
  }

  onBeforeProviderHeaders(handler: RemoteCompactionHeadersHandler): void {
    this.beforeProviderHeaders = handler;
  }
  onContext(handler: RemoteCompactionContextHandler): void {
    this.context = handler;
  }
  onSessionBeforeCompact(handler: RemoteCompactionHookHandler): void {
    this.sessionBeforeCompact = handler;
  }
  onSessionShutdown(handler: RemoteCompactionLifecycleHandler): void {
    this.sessionShutdown = handler;
  }
  onSessionStart(handler: RemoteCompactionLifecycleHandler): void {
    this.sessionStart = handler;
  }
}

function createHarness(
  branch: SessionEntry[],
  options: { model?: Model<Api>; registry?: RouteRegistry; apiKey?: string } = {},
) {
  const selected = options.model ?? codexModel();
  const notices: string[] = [];
  const pi = new RemoteCompactionTestApi();
  const runtime = new CodexProviderRuntime(pi, () => DEFAULT_CONFIG, allTiersCatalog());
  const requests: JsonRecord[] = [];
  const requestHeaders: Array<ProviderHeaders | undefined> = [];
  runtime.transport.request = async function* (_model, body, options) {
    requests.push(withPromptAsInstructions(structuredClone(requireJsonRecord(body))));
    requestHeaders.push(options.headers);
    yield* compactionEvents();
  };

  const manager = {
    getSessionId: () => "session-1",
    getBranch: () => branch,
    getLeafId: () => branch.at(-1)?.id ?? null,
    appendCompaction: () => "",
  };
  const context = {
    model: selected,
    cwd: process.cwd(),
    hasUI: true,
    sessionManager: manager,
    modelRegistry: {
      ...(options.registry ?? routeRegistry()),
      getApiKeyAndHeaders: async () => ({
        ok: true,
        apiKey: options.apiKey ?? accessToken(),
        headers: { "x-remove": null },
      }),
    },
    ui: {
      notify(message: string) {
        notices.push(message);
      },
    },
    isProjectTrusted: () => true,
    getContextUsage: () => ({ tokens: 50_000, contextWindow: 100_000, percent: 50 }),
    getSystemPrompt: () => "system prompt",
  } satisfies RemoteCompactionContext;

  registerRemoteCompaction(pi, runtime, () => DEFAULT_CONFIG);
  return { hooks: pi, runtime, context, requests, requestHeaders, notices };
}

test("requires a callable Pi compaction append capability when capturing runtime scope", () => {
  const harness = createHarness([userEntry("user-1", "Remember BLUE-42.")]);
  const { getBranch, getLeafId, getSessionId } = harness.context.sessionManager;

  for (const sessionManager of [
    { getBranch, getLeafId, getSessionId },
    { getBranch, getLeafId, getSessionId, appendCompaction: "not callable" },
  ]) {
    assert.throws(() => harness.runtime.captureScope({ ...harness.context, sessionManager }), {
      message: "OpenAI Codex requires Pi's compaction-capable session manager.",
    });
  }
});

test("routes manual compaction through the custom provider runtime", async () => {
  const user = userEntry("user-1", "Remember BLUE-42.");
  const harness = createHarness([user]);
  const handler = harness.hooks.sessionBeforeCompact;
  assert.ok(handler);

  const result = requireCompactionResult(
    await handler(
      {
        branchEntries: [user],
        preparation: { firstKeptEntryId: "user-1", tokensBefore: 50_000 },
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      },
      harness.context,
    ),
  );

  assert.equal(harness.requests.length, 1);
  const request = harness.requests[0];
  assert.ok(request);
  assert.match(JSON.stringify(request.input), /Remember BLUE-42/);
  assert.deepEqual(requireJsonRecords(request.input).at(-1), {
    type: "compaction_trigger",
  });
  assert.deepEqual(harness.requestHeaders[0], {
    "x-codex-beta-features": "remote_compaction_v2",
    "x-remove": null,
  });
  const metadata = requireJsonRecord(request.client_metadata);
  const turnMetadata = requireJsonRecord(
    JSON.parse(requireString(metadata[CODEX_TURN_METADATA_HEADER], "turn metadata")),
  );
  assert.deepEqual(turnMetadata["compaction"], {
    trigger: "manual",
    reason: "user_requested",
    implementation: "responses_compaction_v2",
    phase: "standalone_turn",
    strategy: "memento",
  });
  assert.equal(result.compaction.details.kind, CHECKPOINT_ENTRY_TYPE);
  assert.deepEqual(result.compaction.details["compactionDecision"], {
    reason: "manual",
    willRetry: false,
  });
  assert.equal(
    requireJsonRecords(result.compaction.details.history).at(-1)?.encrypted_content,
    "opaque-state",
  );
  assert.ok(result.compaction.usage);
});

test("compacts an OpenAI API model with its API key and no Codex headers or metadata", async () => {
  const user = userEntry("user-1", "Remember BLUE-42.");
  const registry = routeRegistry({ codexModelIds: ["gpt-6.2-sol"] });
  const harness = createHarness([user], {
    model: platformModel("gpt-6.2-sol"),
    registry,
    apiKey: "sk-test-platform",
  });
  const handler = harness.hooks.sessionBeforeCompact;
  assert.ok(handler);
  const compact = () =>
    handler(
      {
        branchEntries: [user],
        preparation: { firstKeptEntryId: "user-1", tokensBefore: 50_000 },
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      },
      harness.context,
    );

  const result = requireCompactionResult(await compact());
  assert.equal(result.compaction.details.kind, CHECKPOINT_ENTRY_TYPE);
  const request = harness.requests[0];
  assert.ok(request);
  assert.deepEqual(requireJsonRecords(request.input).at(-1), { type: "compaction_trigger" });
  assert.equal(Object.hasOwn(request, "client_metadata"), false);
  // The remote compaction feature flag is a Codex backend header.
  assert.deepEqual(harness.requestHeaders[0], { "x-remove": null });
  const headers = { "x-existing": "value" };
  harness.hooks.beforeProviderHeaders?.({ headers }, harness.context);
  assert.deepEqual(headers, { "x-existing": "value" });

  // Pi's own adapter keeps Sign in with ChatGPT, so the package leaves its compaction to Pi.
  const oauth = createHarness([user], {
    model: platformModel("gpt-6.2-sol"),
    registry: routeRegistry({ codexModelIds: ["gpt-6.2-sol"], oauth: true }),
  });
  assert.equal(
    await oauth.hooks.sessionBeforeCompact?.(
      {
        branchEntries: [user],
        preparation: { firstKeptEntryId: "user-1", tokensBefore: 50_000 },
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      },
      oauth.context,
    ),
    undefined,
  );
  assert.equal(oauth.requests.length, 0);
});

test("names the OpenAI API in compaction failures of its models", async () => {
  const user = userEntry("user-1", "Remember BLUE-42.");
  const harness = createHarness([user], {
    model: platformModel("gpt-6.2-sol"),
    registry: routeRegistry({ codexModelIds: ["gpt-6.2-sol"] }),
    apiKey: "sk-test-platform",
  });
  harness.runtime.transport.request = async function* () {
    yield* [];
    throw codexHttpError(401, "Unauthorized", "{}");
  };
  const result = await harness.hooks.sessionBeforeCompact?.(
    {
      branchEntries: [user],
      preparation: { firstKeptEntryId: "user-1", tokensBefore: 50_000 },
      reason: "manual",
      willRetry: false,
      signal: new AbortController().signal,
    },
    harness.context,
  );
  assert.deepEqual(result, { cancel: true });
  assert.deepEqual(harness.hooks.cancellations, [
    "OpenAI API native compaction failed (HTTP 401). History was preserved.",
  ]);
  assert.match(harness.notices[0] ?? "", /^OpenAI API native compaction failed: /);
});

test("sends the branch's leading system message as compaction instructions", async () => {
  const leading: SessionEntry = {
    type: "message",
    id: "system-0",
    parentId: null,
    timestamp: new Date(0).toISOString(),
    message: {
      role: "system",
      content: "",
      sections: { rules: "leading rules" },
      timestamp: 0,
    },
  };
  const user = userEntry("user-1", "Remember BLUE-42.", leading.id);
  const update: SessionEntry = {
    type: "message",
    id: "system-1",
    parentId: user.id,
    timestamp: new Date(2).toISOString(),
    message: { role: "system", content: "", sections: { rules: "updated rules" }, timestamp: 2 },
  };
  for (const [branch, expected] of [
    [[leading, user, update], "leading rules"],
    // A branch without a leading system message (a pre-0.86 session) falls
    // back to Pi's current prompt.
    [[user], "system prompt"],
  ] as const) {
    const harness = createHarness([...branch]);
    const handler = harness.hooks.sessionBeforeCompact;
    assert.ok(handler);
    const context = {
      ...harness.context,
      model: {
        ...harness.context.model,
        compat: { ...harness.context.model.compat, supportsMidConvoSystemMessages: true },
      },
    };
    requireCompactionResult(
      await handler(
        {
          branchEntries: [...branch],
          preparation: { firstKeptEntryId: "user-1", tokensBefore: 50_000 },
          reason: "manual",
          willRetry: false,
          signal: new AbortController().signal,
        },
        context,
      ),
    );
    const request = harness.requests[0];
    assert.ok(request);
    assert.equal(request.instructions, expected);
    const input = requireJsonRecords(request.input);
    assert.deepEqual(
      input.filter((item) => item.role === "developer").map((item) => item.content),
      branch.length > 1 ? ['Updated system prompt section "rules":\n\nupdated rules'] : [],
    );
  }
});

function toolsEntry(id: string, tools: Tool[], parentId: string | null = null): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(0).toISOString(),
    message: { role: "system", content: "system prompt", toolsAdded: tools, timestamp: 0 },
  } satisfies SessionEntry;
}

function requestToolsEntry(id: string, parentId: string, data: unknown): SessionEntry {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: new Date(0).toISOString(),
    customType: REQUEST_TOOLS_ENTRY_TYPE,
    data,
  } satisfies SessionEntry;
}

test("declares the branch's saved request tools in native compaction", async () => {
  const read = toToolDeclaration(createReadTool(process.cwd()));
  const hidden = { ...REPORT_TOOL, name: "hidden_report" };
  const branchTools = [REPORT_TOOL, read, hidden];
  const system = toolsEntry("system-0", branchTools);
  const user = userEntry("user-1", "Remember this.", system.id);
  const harness = createHarness([system, user]);
  const model = harness.context.model;
  // Pi left `hidden_report` out of the turn request, as codemode `only` mode
  // does, so only the saved request tools reproduce what the turn sent.
  const turnTools = requireJsonRecords(requestTools(model, [REPORT_TOOL, read]));
  const saved = requestToolsData(model, turnTools, new Map([["report", "value"]]));
  const handler = harness.hooks.sessionBeforeCompact;
  assert.ok(handler);
  const compact = async (branchEntries: SessionEntry[]) =>
    requireCompactionResult(
      await handler(
        {
          branchEntries,
          preparation: { firstKeptEntryId: "user-1", tokensBefore: 50_000 },
          reason: "manual",
          willRetry: false,
          signal: new AbortController().signal,
        },
        harness.context,
      ),
    );
  const transcriptTools = requestTools(model, branchTools);
  assert.equal(
    requireJsonRecords(transcriptTools).find((item) => item.name === read.name)?.["strict"],
    true,
  );

  await compact([system, user, requestToolsEntry("tools-1", user.id, saved)]);
  assert.deepEqual(harness.requests.at(-1)?.tools, turnTools);

  // The latest parseable entry for the selected model wins.
  const other = requestToolsData({ ...model, id: "other-model" }, [], new Map());
  const earlier = requestToolsData(model, requireJsonRecords(transcriptTools), new Map());
  for (const later of [
    other,
    { ...saved, version: 2 },
    { ...saved, tools: ["not an object"] },
    { ...saved, grammarToolInputProperties: [["report"]] },
  ]) {
    await compact([
      system,
      user,
      requestToolsEntry("tools-1", user.id, earlier),
      requestToolsEntry("tools-2", "tools-1", saved),
      requestToolsEntry("tools-3", "tools-2", later),
    ]);
    assert.deepEqual(harness.requests.at(-1)?.tools, turnTools);
  }

  // A branch without a saved entry for the model, such as one an older
  // version wrote, declares the transcript's current tools.
  for (const branch of [
    [system, user],
    [system, user, requestToolsEntry("tools-1", user.id, other)],
  ]) {
    await compact(branch);
    assert.deepEqual(harness.requests.at(-1)?.tools, transcriptTools);
  }
});

test("keeps apply_patch history as custom tool calls in sessions without tool declarations", async () => {
  // Pi sessions from before transcript tool declarations declare no tools and
  // have no saved request tools.
  const user = userEntry("user-1", "Patch the file.");
  const patch = "*** Begin Patch\n*** End Patch";
  const call: SessionEntry = {
    ...assistantEntry("assistant-1", user.id, ""),
    message: {
      ...assistantEntry("assistant-1", user.id, "").message,
      content: [
        {
          type: "toolCall",
          id: "call_patch|ctc_patch",
          name: "apply_patch",
          arguments: { patch },
        },
      ],
      stopReason: "toolUse",
    },
  };
  const result: SessionEntry = {
    type: "message",
    id: "result-1",
    parentId: call.id,
    timestamp: new Date().toISOString(),
    message: {
      role: "toolResult",
      toolCallId: "call_patch|ctc_patch",
      toolName: "apply_patch",
      content: [{ type: "text", text: "Done" }],
      isError: false,
      timestamp: Date.now(),
    },
  };
  const branch = [user, call, result];
  const harness = createHarness(branch);
  const handler = harness.hooks.sessionBeforeCompact;
  assert.ok(handler);
  const types = async (activeTools: string[]) => {
    harness.hooks.activeTools = activeTools;
    requireCompactionResult(
      await handler(
        {
          branchEntries: branch,
          preparation: { firstKeptEntryId: "user-1", tokensBefore: 50_000 },
          reason: "manual",
          willRetry: false,
          signal: new AbortController().signal,
        },
        harness.context,
      ),
    );
    return requireJsonRecords(harness.requests.at(-1)?.input)
      .map((item) => item.type)
      .filter((type) => isString(type) && type.includes("call"));
  };

  // The next turn declares the active apply_patch, so compaction encodes its
  // calls as that turn will.
  assert.deepEqual(await types(["apply_patch"]), ["custom_tool_call", "custom_tool_call_output"]);
  assert.deepEqual(await types([]), ["function_call", "function_call_output"]);
});

test("saves request tools in a parseable and order-independent form", () => {
  const tools = [{ type: "function", name: "report" }];
  const codexTest = { provider: "openai-codex", id: "gpt-test" };
  const data = requestToolsData(
    codexTest,
    tools,
    new Map([
      ["zeta", "input"],
      ["alpha", "patch"],
    ]),
  );
  assert.deepEqual(data.grammarToolInputProperties, [
    ["alpha", "patch"],
    ["zeta", "input"],
  ]);
  const branch = [requestToolsEntry("tools-1", "user-1", data)];
  assert.deepEqual(latestRequestTools(branch, codexTest), {
    tools,
    grammarToolInputProperties: new Map([
      ["alpha", "patch"],
      ["zeta", "input"],
    ]),
  });
  assert.equal(requestToolsChanged(branch, structuredClone(data)), false);
  assert.equal(
    requestToolsChanged(branch, requestToolsData(codexTest, tools, new Map([["zeta", "input"]]))),
    true,
  );
  assert.equal(requestToolsChanged(branch, { ...data, modelId: "other-model" }), true);
  // Each provider keeps its own tools for a model id. Entries from before the provider was
  // recorded belong to `openai-codex`.
  assert.equal(latestRequestTools(branch, { provider: "openai", id: "gpt-test" }), undefined);
  assert.equal(requestToolsChanged(branch, { ...data, provider: "openai" }), true);
  const { provider: _provider, ...legacy } = data;
  assert.deepEqual(
    latestRequestTools([requestToolsEntry("tools-legacy", "user-1", legacy)], codexTest)?.tools,
    tools,
  );
});

test("classifies every Pi compaction lifecycle in official Codex metadata", async (t) => {
  const cases = [
    {
      reason: "manual",
      willRetry: false,
      expected: {
        trigger: "manual",
        reason: "user_requested",
        implementation: "responses_compaction_v2",
        phase: "standalone_turn",
        strategy: "memento",
      },
    },
    {
      reason: "threshold",
      willRetry: false,
      expected: {
        trigger: "auto",
        reason: "context_limit",
        implementation: "responses_compaction_v2",
        phase: "pre_turn",
        strategy: "memento",
      },
    },
    {
      reason: "overflow",
      willRetry: true,
      expected: {
        trigger: "auto",
        reason: "context_limit",
        implementation: "responses_compaction_v2",
        phase: "mid_turn",
        strategy: "memento",
      },
    },
  ] as const;

  for (const candidate of cases) {
    await t.test(candidate.reason, async () => {
      const user = userEntry("user-1", "Remember BLUE-42.");
      const harness = createHarness([user]);
      const handler = harness.hooks.sessionBeforeCompact;
      assert.ok(handler);
      const result = requireCompactionResult(
        await handler(
          {
            branchEntries: [user],
            preparation: { firstKeptEntryId: "user-1", tokensBefore: 50_000 },
            reason: candidate.reason,
            willRetry: candidate.willRetry,
            signal: new AbortController().signal,
          },
          harness.context,
        ),
      );

      const metadata = requireJsonRecord(harness.requests[0]?.client_metadata);
      const turnMetadata = requireJsonRecord(
        JSON.parse(requireString(metadata[CODEX_TURN_METADATA_HEADER], "turn metadata")),
      );
      assert.deepEqual(turnMetadata["compaction"], candidate.expected);
      assert.deepEqual(result.compaction.details["compactionDecision"], {
        reason: candidate.reason,
        willRetry: candidate.willRetry,
      });
    });
  }
});

test("preserves a proven committed prefix in overflow compaction", async () => {
  const user = userEntry("user-1", "finish this task");
  const committedItem: ResponsesOutputMessageItem = {
    type: "message",
    id: "msg_committed",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "committed progress", annotations: [] }],
  };
  const native = {
    type: "custom",
    id: "native-1",
    parentId: "user-1",
    timestamp: new Date().toISOString(),
    customType: NATIVE_RESPONSE_ENTRY_TYPE,
    data: nativeResponseData(
      "gpt-test",
      "resp_overflow",
      [committedItem],
      [
        {
          itemCount: 1,
          terminalType: "response.incomplete",
          terminalReason: "max_output_tokens",
        },
        {
          itemCount: 0,
          terminalType: "response.failed",
          terminalReason: "context_length_exceeded",
        },
      ],
    ),
  } satisfies SessionEntry;
  const failed = {
    type: "message",
    id: "assistant-error",
    parentId: "native-1",
    timestamp: new Date().toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "text", text: "committed progress" }],
      api: "openai-codex-responses",
      provider: "openai-codex",
      model: "gpt-test",
      responseId: "resp_overflow",
      usage: {
        input: 100_000,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 100_005,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: "context_length_exceeded",
      timestamp: Date.now(),
    },
  } satisfies SessionEntry;
  const branch = [user, native, failed];
  const harness = createHarness(branch);
  const handler = harness.hooks.sessionBeforeCompact;
  assert.ok(handler);

  const result = requireCompactionResult(
    await handler(
      {
        branchEntries: branch,
        preparation: { firstKeptEntryId: "user-1", tokensBefore: 100_005 },
        reason: "overflow",
        willRetry: true,
        signal: new AbortController().signal,
      },
      harness.context,
    ),
  );

  assert.equal(harness.requests.length, 1);
  const input = requireJsonRecords(harness.requests[0]?.input);
  assert.match(JSON.stringify(input), /finish this task.*committed progress/);
  assert.deepEqual(input.at(-1), { type: "compaction_trigger" });
  assert.doesNotMatch(JSON.stringify(input), /context_length_exceeded/);
  assert.deepEqual(result.compaction.details["compactionDecision"], {
    reason: "overflow",
    willRetry: true,
  });
});

test("captures session scope and suppresses Pi's marker summary", () => {
  const user = userEntry("user-1", "Remember BLUE-42.");
  const checkpoint = {
    type: "compaction",
    id: "compact-1",
    parentId: "user-1",
    timestamp: new Date().toISOString(),
    summary: "marker",
    firstKeptEntryId: "user-1",
    tokensBefore: 50_000,
    details: {
      kind: CHECKPOINT_ENTRY_TYPE,
      version: 1,
      modelId: "gpt-test",
      history: [
        { role: "user", content: [{ type: "input_text", text: "Remember BLUE-42." }] },
        { type: "compaction", encrypted_content: "opaque-state" },
      ],
    },
  } satisfies SessionEntry;
  const harness = createHarness([user, checkpoint]);
  const handler = harness.hooks.context;
  assert.ok(handler);

  const result = requireContextResult(
    handler(
      {
        messages: [
          {
            role: "compactionSummary",
            summary: "marker",
            tokensBefore: 1,
            timestamp: Date.now(),
          },
          { role: "user", content: "next", timestamp: Date.now() },
        ],
      },
      harness.context,
    ),
  );

  assert.deepEqual(
    result.messages.map((message) => message.role),
    ["user"],
  );
});

test("preserves validated compaction decisions in checkpoint data", () => {
  const checkpoint = {
    kind: CHECKPOINT_ENTRY_TYPE,
    version: 1,
    modelId: "gpt-test",
    history: [{ type: "compaction", encrypted_content: "opaque-state" }],
    compactionDecision: { reason: "overflow", willRetry: true },
  };

  assert.deepEqual(parseCheckpoint(checkpoint)?.compactionDecision, {
    reason: "overflow",
    willRetry: true,
  });
  assert.equal(
    parseCheckpoint({
      ...checkpoint,
      compactionDecision: { reason: "unknown", willRetry: true },
    }),
    undefined,
  );
});

test("fails closed when runtime compaction fails", async () => {
  const user = userEntry("user-1", "hello");
  const harness = createHarness([user]);
  harness.runtime.transport.request = async function* () {
    yield* [];
    throw new Error("backend failure");
  };
  const handler = harness.hooks.sessionBeforeCompact;
  assert.ok(handler);

  const result = await handler(
    {
      branchEntries: [user],
      preparation: { firstKeptEntryId: "user-1", tokensBefore: 50_000 },
      reason: "threshold",
      willRetry: false,
      signal: new AbortController().signal,
    },
    harness.context,
  );

  assert.deepEqual(result, { cancel: true });
  assert.match(harness.notices[0] ?? "", /native compaction failed/);
  assert.deepEqual(harness.hooks.cancellations, [
    "OpenAI Codex native compaction failed. History was preserved.",
  ]);
});

test("normalizes non-Error runtime compaction failures", async () => {
  const user = userEntry("user-1", "hello");
  const harness = createHarness([user]);
  harness.runtime.transport.request = async function* () {
    yield* [];
    // oxlint-disable-next-line typescript/only-throw-error -- This test verifies normalization of an external non-Error failure.
    throw "backend failure";
  };
  const handler = harness.hooks.sessionBeforeCompact;
  assert.ok(handler);

  const result = await handler(
    {
      branchEntries: [user],
      preparation: { firstKeptEntryId: "user-1", tokensBefore: 50_000 },
      reason: "threshold",
      willRetry: false,
      signal: new AbortController().signal,
    },
    harness.context,
  );

  assert.deepEqual(result, { cancel: true });
  assert.match(harness.notices[0] ?? "", /native compaction failed with a non-Error value/);
});

test("cancellation reasons name only statuses, codes, and the kind of failure", () => {
  const failed = "OpenAI Codex native compaction failed";
  const cases: Array<[unknown, string]> = [
    [
      new CodexApiError("private provider text", "context_length_exceeded", {}, { status: 400 }),
      `${failed} (HTTP 400, context_length_exceeded). History was preserved.`,
    ],
    [
      new CodexApiError("private provider text", "Not An Identifier!", {}),
      `${failed}. History was preserved.`,
    ],
    [
      codexHttpError(503, "Service Unavailable", '{"error":{"message":"private provider text"}}'),
      `${failed} (HTTP 503). History was preserved.`,
    ],
    [
      new WebSocketCloseError("private provider text", {
        code: 1011,
        reason: "private provider text",
        wasClean: false,
      }),
      `${failed} (WebSocket close code 1011). History was preserved.`,
    ],
    [
      new CodexProtocolError("Invalid Codex SSE JSON: private provider text", "{", undefined),
      `${failed} (invalid Codex response). History was preserved.`,
    ],
    [new Error("private provider text"), `${failed}. History was preserved.`],
    ["private provider text", `${failed}. History was preserved.`],
  ];
  for (const [error, reason] of cases) {
    assert.equal(cancellationReason(error), reason);
    assert.doesNotMatch(cancellationReason(error), /private/);
  }
});

test("publishes why native compaction was cancelled, but not for aborts or successes", async () => {
  const user = userEntry("user-1", "hello");
  const event = (signal: AbortSignal) => ({
    branchEntries: [user],
    preparation: { firstKeptEntryId: "user-1", tokensBefore: 50_000 },
    reason: "threshold" as const,
    willRetry: false,
    signal,
  });

  const failing = createHarness([user]);
  failing.runtime.transport.request = async function* () {
    yield* [];
    throw codexHttpError(500, "Internal Server Error", "private provider text");
  };
  assert.ok(failing.hooks.sessionBeforeCompact);
  assert.deepEqual(
    await failing.hooks.sessionBeforeCompact(event(new AbortController().signal), failing.context),
    { cancel: true },
  );
  assert.deepEqual(failing.hooks.cancellations, [
    "OpenAI Codex native compaction failed (HTTP 500). History was preserved.",
  ]);

  const aborted = createHarness([user]);
  const controller = new AbortController();
  aborted.runtime.transport.request = async function* () {
    yield* [];
    controller.abort();
    throw new Error("aborted");
  };
  assert.ok(aborted.hooks.sessionBeforeCompact);
  await aborted.hooks.sessionBeforeCompact(event(controller.signal), aborted.context);
  assert.deepEqual(aborted.hooks.cancellations, []);

  const succeeding = createHarness([user]);
  assert.ok(succeeding.hooks.sessionBeforeCompact);
  const result = await succeeding.hooks.sessionBeforeCompact(
    event(new AbortController().signal),
    succeeding.context,
  );
  assert.ok(result && "compaction" in result);
  assert.deepEqual(succeeding.hooks.cancellations, []);
});

test("the Pi adapter publishes cancellations on the shared compaction channel", () => {
  const emitted: unknown[][] = [];
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- This guarded broad third-party API boundary lets the focused adapter test fail immediately on every unimplemented member.
  const pi: ExtensionAPI = Object.assign(Object.create(null), {
    events: {
      emit(channel: string, data: unknown) {
        emitted.push([channel, data]);
      },
      on: () => () => {},
    },
  });
  remoteCompactionApi(pi).publishCancellation("A synthetic reason.");
  // The channel name is a contract shared with pi-anthropic-compat and pi-compact-assistant.
  assert.equal(COMPACTION_CANCELLED_CHANNEL, "compaction:cancelled");
  assert.deepEqual(emitted, [
    ["compaction:cancelled", { source: "pi-openai-codex-compat", reason: "A synthetic reason." }],
  ]);
});
