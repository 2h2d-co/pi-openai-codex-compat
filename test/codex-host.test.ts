import {
  requireJsonRecord,
  requireJsonRecords,
} from "../extensions/openai-codex-compat/codex-protocol.ts";
import { isString, requireString } from "../extensions/openai-codex-compat/value-contracts.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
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
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CONFIG_FILE } from "../extensions/openai-codex-compat/config.ts";
import { REQUEST_TOOLS_ENTRY_TYPE } from "../extensions/openai-codex-compat/request-tools-entry.ts";
import type { JsonRecord } from "../extensions/openai-codex-compat/codex-protocol.ts";
import { compactionEvents } from "./codex-provider/codex-provider-harness.ts";
import { catalogResponse } from "./support/model-catalog.ts";
import { withPromptAsInstructions } from "./support/wire-prompt.ts";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extensionPath = resolve(rootDir, "extensions/index.ts");

function accessToken(): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: "account-1" },
    }),
  ).toString("base64url");
  return `${header}.${claims}.signature`;
}

function sseResponse(events: readonly JsonRecord[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function assistantMessages(branch: ReturnType<SessionManager["getBranch"]>): AssistantMessage[] {
  return branch.flatMap((entry) =>
    entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
  );
}

test("Pi executes done calls and preserves current instructions across reload and native compaction", async (t) => {
  t.mock.method(globalThis, "WebSocket", function () {
    throw new Error("The mocked SSE host test must not open a WebSocket.");
  });
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-codex-host-"));
  const cwd = join(tempRoot, "cwd");
  const agentDir = join(tempRoot, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, CONFIG_FILE),
    JSON.stringify({
      applyPatch: false,
      speed: "standard",
      imageGeneration: false,
      videoView: false,
      responsesLite: false,
      webRun: false,
      webSearch: "disabled",
    }),
  );

  const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  const previousFetch = globalThis.fetch;
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
    await rm(tempRoot, { recursive: true, force: true });
  });

  const requests: JsonRecord[] = [];
  globalThis.fetch = async (input, init) => {
    const catalog = catalogResponse(input);
    if (catalog) return catalog;
    const requestBody = init?.body;
    const compressed = new Headers(init?.headers).get("content-encoding") === "zstd";
    const requestText = isString(requestBody)
      ? requestBody
      : requestBody instanceof Uint8Array
        ? compressed
          ? zstdDecompressSync(requestBody).toString("utf8")
          : new TextDecoder().decode(requestBody)
        : undefined;
    if (!requestText) throw new Error("Codex request body was not JSON text");
    const request = withPromptAsInstructions(requireJsonRecord(JSON.parse(requestText)));
    requests.push(request);
    if (requireJsonRecords(request.input).some((item) => item.type === "compaction_trigger")) {
      return sseResponse(compactionEvents());
    }
    if (requests.length === 1) {
      const completeCall = {
        type: "function_call",
        id: "fc_complete",
        call_id: "call_complete",
        name: "report",
        status: "incomplete",
        arguments: '{"value":"complete"}',
      };
      return sseResponse([
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...completeCall, arguments: "" },
        },
        { type: "response.output_item.done", output_index: 0, item: completeCall },
        {
          type: "response.output_item.added",
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_partial",
            call_id: "call_partial",
            name: "report",
            status: "in_progress",
            arguments: '{"value":',
          },
        },
        {
          type: "response.incomplete",
          response: {
            id: "response-mixed",
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            output: [
              {
                type: "function_call",
                id: "fc_terminal_only",
                call_id: "call_terminal_only",
                name: "report",
                status: "completed",
                arguments: '{"value":"terminal"}',
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          },
        },
      ]);
    }
    return sseResponse([
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "message",
          id: "message-finished",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "finished", annotations: [] }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: "response-finished",
          status: "completed",
          usage: { input_tokens: 15, output_tokens: 2, total_tokens: 17 },
        },
      },
    ]);
  };

  const credentials = new InMemoryCredentialStore();
  await credentials.modify(
    "openai-codex",
    async () =>
      ({
        type: "oauth",
        access: accessToken(),
        refresh: "unused-refresh-token",
        expires: Date.now() + 60 * 60 * 1_000,
      }) satisfies Credential,
  );
  const modelRuntime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    allowModelNetwork: false,
  });
  const model = modelRuntime.getModel("openai-codex", "gpt-5.6-luna");
  assert.ok(model);
  const settingsManager = SettingsManager.inMemory({
    transport: "sse",
    retry: { enabled: false, provider: { timeoutMs: 30_000, maxRetries: 0 } },
    compaction: { enabled: false, keepRecentTokens: 1 },
  });
  const reports: string[] = [];
  const report = defineTool({
    name: "report",
    label: "Report",
    description: "Report a value.",
    parameters: Type.Object({ value: Type.String() }),
    async execute(_toolCallId, params) {
      reports.push(params.value);
      return {
        content: [{ type: "text", text: "completed" }],
        details: {},
      };
    },
  });
  let systemPrompt = "Use the report tool.";
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalExtensionPaths: [extensionPath],
    systemPromptOverride: () => systemPrompt,
    appendSystemPromptOverride: () => [],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const created = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    settingsManager,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader,
    model,
    noTools: "builtin",
    customTools: [report],
  });
  const extensionErrors: string[] = [];
  // A bound listener keeps the headless SDK's reload lifecycle active.
  await created.session.bindExtensions({
    onError(error) {
      extensionErrors.push(error.error);
    },
  });
  t.after(() => created.session.dispose());

  await created.session.prompt("Inspect both values.", { expandPromptTemplates: false });

  assert.deepEqual(reports, ["complete"]);
  assert.equal(requests.length, 2);
  const secondInput = requireJsonRecords(requests[1]?.input);
  assert.equal(secondInput.filter((item) => item.type === "function_call").length, 1);
  assert.equal(secondInput.filter((item) => item.type === "function_call_output").length, 1);
  assert.match(JSON.stringify(secondInput), /call_complete|completed/);
  assert.doesNotMatch(JSON.stringify(secondInput), /call_partial|call_terminal_only/);
  const assistants = assistantMessages(created.session.sessionManager.getBranch());
  assert.deepEqual(
    assistants.map((message) => message.stopReason),
    ["toolUse", "stop"],
  );
  assert.equal(assistants[0]?.content.filter((block) => block.type === "toolCall").length, 1);

  // Pi names the request's model in its own section before the working directory.
  const modelSection = `<model>\nYou are powered by the model ${model.name} (id: ${model.id}, provider: ${model.provider}).\n</model>`;
  const originalPrompt = `${systemPrompt}\n\n${modelSection}\n\n<cwd>\n${cwd}\n</cwd>`;
  assert.equal(requests[0]?.instructions, originalPrompt);
  systemPrompt = "Use the reloaded instructions.";
  const currentPrompt = `${systemPrompt}\n\n${modelSection}\n\n<cwd>\n${cwd}\n</cwd>`;
  const promptUpdate = (request: JsonRecord | undefined) =>
    requireJsonRecords(request?.input).filter(
      (item) =>
        item.role === "developer" &&
        JSON.stringify(item.content).includes(
          'Updated system prompt section \\"preamble\\":\\n\\nUse the reloaded instructions.',
        ),
    );
  await created.session.reload();
  created.session.setActiveToolsByName([]);
  await created.session.prompt("Continue after reload.", { expandPromptTemplates: false });
  // The leading system message stays the prompt; the reload becomes an
  // inline developer update, as Pi AI's Codex adapter sends it.
  const reloadedRequest = requests.at(-1);
  assert.equal(reloadedRequest?.instructions, originalPrompt);
  assert.deepEqual(reloadedRequest?.tools, []);
  assert.equal(promptUpdate(reloadedRequest).length, 1);
  assert.doesNotMatch(
    JSON.stringify(reloadedRequest?.input),
    /Use the report tool|additional_tools/,
  );

  await created.session.compact();
  const compactedRequest = requests.at(-1);
  assert.equal(compactedRequest?.instructions, originalPrompt);
  assert.deepEqual(compactedRequest?.tools, []);
  assert.equal(promptUpdate(compactedRequest).length, 1);
  assert.ok(
    requireJsonRecords(compactedRequest?.input).some((item) => item.type === "compaction_trigger"),
  );

  // Pi rebuilds its transcript from the compaction snapshot, so the leading
  // system message now carries the reloaded prompt. The checkpoint history
  // keeps the inline developer update outside the retained-context budget.
  await created.session.prompt("Continue after compaction.", { expandPromptTemplates: false });
  const continuedRequest = requests.at(-1);
  assert.equal(continuedRequest?.instructions, currentPrompt);
  assert.deepEqual(continuedRequest?.tools, []);
  assert.match(JSON.stringify(continuedRequest?.input), /opaque-state/);
  assert.equal(promptUpdate(continuedRequest).length, 1);
  assert.doesNotMatch(
    JSON.stringify(continuedRequest?.input),
    /Use the report tool|remote compaction checkpoint/,
  );
  assert.deepEqual(extensionErrors, []);
});

for (const mode of ["on", "only"] as const) {
  test(`native compaction declares the tools turn requests declared under codemode ${mode} mode`, async (t) => {
    t.mock.method(globalThis, "WebSocket", function () {
      throw new Error("The mocked SSE host test must not open a WebSocket.");
    });
    const tempRoot = await mkdtemp(join(tmpdir(), "pi-codex-codemode-"));
    const cwd = join(tempRoot, "cwd");
    const agentDir = join(tempRoot, "agent");
    await mkdir(cwd, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, CONFIG_FILE),
      JSON.stringify({
        applyPatch: false,
        speed: "standard",
        imageGeneration: false,
        videoView: false,
        responsesLite: false,
        webRun: false,
        webSearch: "disabled",
      }),
    );
    const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
    const previousFetch = globalThis.fetch;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    t.after(async () => {
      globalThis.fetch = previousFetch;
      if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
      else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
      await rm(tempRoot, { recursive: true, force: true });
    });

    const turns: JsonRecord[] = [];
    const compactions: JsonRecord[] = [];
    globalThis.fetch = async (input, init) => {
      const catalog = catalogResponse(input);
      if (catalog) return catalog;
      const body = init?.body;
      const text = isString(body)
        ? body
        : body instanceof Uint8Array
          ? new Headers(init?.headers).get("content-encoding") === "zstd"
            ? zstdDecompressSync(body).toString("utf8")
            : new TextDecoder().decode(body)
          : undefined;
      if (!text) throw new Error("Codex request body was not JSON text");
      const request = requireJsonRecord(JSON.parse(text));
      if (requireJsonRecords(request.input).some((item) => item.type === "compaction_trigger")) {
        compactions.push(request);
        return sseResponse(compactionEvents());
      }
      turns.push(request);
      return sseResponse([
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "message",
            id: "message-finished",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "finished", annotations: [] }],
          },
        },
        {
          type: "response.completed",
          response: {
            id: "response-finished",
            status: "completed",
            usage: { input_tokens: 15, output_tokens: 2, total_tokens: 17 },
          },
        },
      ]);
    };

    const credentials = new InMemoryCredentialStore();
    await credentials.modify(
      "openai-codex",
      async () =>
        ({
          type: "oauth",
          access: accessToken(),
          refresh: "unused-refresh-token",
          expires: Date.now() + 60 * 60 * 1_000,
        }) satisfies Credential,
    );
    const modelRuntime = await ModelRuntime.create({
      credentials,
      modelsPath: null,
      allowModelNetwork: false,
    });
    const model = modelRuntime.getModel("openai-codex", "gpt-5.6-luna");
    assert.ok(model);
    const settingsManager = SettingsManager.inMemory({
      transport: "sse",
      retry: { enabled: false, provider: { timeoutMs: 30_000, maxRetries: 0 } },
      compaction: { enabled: false, keepRecentTokens: 1 },
      codemode: { mode },
    });
    const execute = async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} });
    const report = defineTool({
      name: "report",
      label: "Report",
      description: "Report a value.",
      parameters: Type.Object({ value: Type.String() }),
      // An output schema makes codemode `on` mode append the script call to the description.
      outputSchema: Type.Object({ value: Type.String() }),
      execute: async () => ({
        content: [{ type: "text" as const, text: "ok" }],
        structuredContent: { value: "ok" },
        details: {},
      }),
    });
    const handoff = defineTool({
      name: "handoff",
      label: "Handoff",
      description: "Hand off the session.",
      parameters: Type.Object({ goal: Type.String() }),
      exposure: "model-only",
      execute,
    });
    const sessionManager = SessionManager.inMemory(cwd);
    // A fresh extension load has no cached turn template, as after resume.
    const createSession = async () => {
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        additionalExtensionPaths: [extensionPath],
        extensionFactories: [createCodemodeExtension()],
        systemPromptOverride: () => "Use the tools.",
        appendSystemPromptOverride: () => [],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      });
      await resourceLoader.reload();
      assert.deepEqual(resourceLoader.getExtensions().errors, []);
      const created = await createAgentSession({
        cwd,
        agentDir,
        modelRuntime,
        settingsManager,
        sessionManager,
        resourceLoader,
        model,
        noTools: "builtin",
        customTools: [report, handoff],
      });
      const errors: string[] = [];
      await created.session.bindExtensions({
        onError(error) {
          errors.push(error.error);
        },
      });
      t.after(() => created.session.dispose());
      return { session: created.session, errors };
    };

    const first = await createSession();
    first.session.setActiveToolsByName(["report", "handoff", "codemode"]);
    await first.session.prompt("Report a value.", { expandPromptTemplates: false });
    const turnTools = requireJsonRecords(turns.at(-1)?.tools);
    const reportTool = turnTools.find((tool) => tool.name === "report");
    if (mode === "on") {
      assert.match(
        requireString(reportTool?.["description"], "report description"),
        /Codemode: `tools.report\(args\)` resolves to `\{ value \}`\./,
      );
    } else {
      assert.equal(reportTool, undefined);
    }
    assert.equal(
      turnTools.find((tool) => tool.name === "handoff")?.["description"],
      "Hand off the session.",
    );

    await first.session.compact();
    assert.deepEqual(compactions.at(-1)?.tools, turnTools);
    assert.deepEqual(first.errors, []);

    await first.session.prompt("Continue.", { expandPromptTemplates: false });
    const continued = turns.at(-1)?.tools;
    // Turns with unchanged tools save them once.
    const saved = sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === REQUEST_TOOLS_ENTRY_TYPE);
    assert.equal(saved.length, 1);
    const second = await createSession();
    await second.session.compact();
    assert.deepEqual(compactions.at(-1)?.tools, continued);
    assert.deepEqual(second.errors, []);
  });
}

test("tree navigation keeps the configured Codex tools", async (t) => {
  t.mock.method(globalThis, "WebSocket", function () {
    throw new Error("The mocked SSE host test must not open a WebSocket.");
  });
  const tempRoot = await mkdtemp(join(tmpdir(), "pi-codex-tree-"));
  const cwd = join(tempRoot, "cwd");
  const agentDir = join(tempRoot, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, CONFIG_FILE),
    JSON.stringify({
      applyPatch: true,
      imageGeneration: false,
      videoView: false,
      webRun: false,
    }),
  );
  const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  const previousFetch = globalThis.fetch;
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
    await rm(tempRoot, { recursive: true, force: true });
  });
  globalThis.fetch = async (input) =>
    catalogResponse(input) ??
    sseResponse([
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "message",
          id: "message-done",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "done", annotations: [] }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: "response-done",
          status: "completed",
          usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
        },
      },
    ]);

  const credentials = new InMemoryCredentialStore();
  await credentials.modify(
    "openai-codex",
    async () =>
      ({
        type: "oauth",
        access: accessToken(),
        refresh: "unused-refresh-token",
        expires: Date.now() + 60 * 60 * 1_000,
      }) satisfies Credential,
  );
  const modelRuntime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    allowModelNetwork: false,
  });
  const model = modelRuntime.getModel("openai-codex", "gpt-6-luna");
  assert.ok(model);
  const settingsManager = SettingsManager.inMemory({
    transport: "sse",
    retry: { enabled: false, provider: { timeoutMs: 30_000, maxRetries: 0 } },
    compaction: { enabled: false, keepRecentTokens: 1 },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalExtensionPaths: [extensionPath],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    settingsManager,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader,
    model,
  });
  const extensionErrors: string[] = [];
  await session.bindExtensions({
    onError(error) {
      extensionErrors.push(error.error);
    },
  });
  t.after(() => session.dispose());

  await session.prompt("Say done.", { expandPromptTemplates: false });
  const configured = session.getActiveToolNames().toSorted();
  assert.deepEqual(configured, ["apply_patch", "exec_command", "read", "write_stdin"]);
  const userEntry = session.sessionManager
    .getBranch()
    .find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(userEntry);
  // Pi activates registered tools the branch never declared, such as `shell_command`, `web.run`,
  // and `image_gen.imagegen`, before it emits `session_tree`.
  await session.navigateTree(userEntry.id, { summarize: false });
  assert.deepEqual(session.getActiveToolNames().toSorted(), configured);
  assert.deepEqual(extensionErrors, []);
});
