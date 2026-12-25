import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { CHECKPOINT_ENTRY_TYPE } from "../extensions/openai-codex-compat/compaction-checkpoint.ts";
import { routeRegistry } from "./support/route-registry.ts";
import { DEFAULT_CONFIG } from "../extensions/openai-codex-compat/config.ts";
import registerCodexModelPolicy, {
  type CodexModelPolicyApi,
  type CodexModelPolicyContext,
  type CodexModelPolicyEvent,
} from "../extensions/openai-codex-compat/model-policy.ts";

type TestHandler = (
  event: CodexModelPolicyEvent | undefined,
  ctx: CodexModelPolicyContext,
) => Promise<void> | void;

function model(provider: string, id: string, api: Api): Model<Api> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl: "https://example.test",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 10_000,
  } satisfies Model<Api>;
}

const codexModel = model("openai-codex", "gpt-test", "openai-codex-responses");
const foreignModel = model("anthropic", "claude-test", "anthropic-messages");

function checkpointEntry(): SessionEntry {
  return {
    type: "compaction",
    id: "compact-1",
    parentId: null,
    timestamp: new Date().toISOString(),
    summary: "marker",
    firstKeptEntryId: "compact-1",
    tokensBefore: 50_000,
    details: {
      kind: CHECKPOINT_ENTRY_TYPE,
      version: 1,
      modelId: codexModel.id,
      history: [{ type: "compaction", encrypted_content: "opaque-state" }],
    },
  } satisfies SessionEntry;
}

function createHarness(
  branch: SessionEntry[],
  initialModel: Model<Api>,
  initialTools = ["read", "edit", "write", "bash"],
) {
  const handlers = new Map<string, TestHandler>();
  const notices: Array<{ message: string; level: string }> = [];
  const setModelCalls: Model<Api>[] = [];
  let activeTools = initialTools;
  let selectedModel = initialModel;

  const context = {
    cwd: process.cwd(),
    isProjectTrusted: () => true,
    get model() {
      return selectedModel;
    },
    modelRegistry: routeRegistry(),
    sessionManager: {
      getBranch: () => branch,
    },
    ui: {
      notify(message, level) {
        notices.push({ message, level: level ?? "info" });
      },
    },
  } satisfies CodexModelPolicyContext;

  const pi: CodexModelPolicyApi = {
    onModelSelect: (handler) =>
      handlers.set("model_select", (event, ctx) => {
        if (!event) throw new Error("model_select test event is missing.");
        return handler(event, ctx);
      }),
    onSessionStart: (handler) => handlers.set("session_start", (_event, ctx) => handler(ctx)),
    onSessionTree: (handler) => handlers.set("session_tree", (_event, ctx) => handler(ctx)),
    onSessionShutdown: (handler) => handlers.set("session_shutdown", () => handler()),
    getActiveTools: () => activeTools,
    setActiveTools(names: string[]) {
      activeTools = names;
    },
    async setModel(nextModel: Model<Api>) {
      setModelCalls.push(nextModel);
      const previousModel = selectedModel;
      selectedModel = nextModel;
      await handlers.get("model_select")?.(
        {
          model: nextModel,
          previousModel,
          source: "set",
        },
        context,
      );
      return true;
    },
  };

  registerCodexModelPolicy(pi, () => DEFAULT_CONFIG);

  const select = async (nextModel: Model<Api>, source: CodexModelPolicyEvent["source"] = "set") => {
    const previousModel = selectedModel;
    selectedModel = nextModel;
    await handlers.get("model_select")?.({ model: nextModel, previousModel, source }, context);
  };

  return {
    activeTools: () => activeTools,
    /** Replace the active tools as Pi's branch restore does, without running the policy. */
    restoreTools(names: string[]) {
      activeTools = names;
    },
    handlers,
    notices,
    select,
    selectedModel: () => selectedModel,
    setModelCalls,
    context,
  };
}

test("activates extension tools only for OpenAI Codex models", async () => {
  const harness = createHarness([], codexModel);
  await harness.handlers.get("session_start")?.(undefined, harness.context);
  assert.deepEqual(harness.activeTools(), [
    "read",
    "apply_patch",
    "exec_command",
    "write_stdin",
    "image_gen.imagegen",
    "video_view",
  ]);

  await harness.select(foreignModel);
  assert.deepEqual(harness.activeTools(), ["read", "edit", "write", "bash"]);

  await harness.select(codexModel);
  assert.deepEqual(harness.activeTools(), [
    "read",
    "apply_patch",
    "exec_command",
    "write_stdin",
    "image_gen.imagegen",
    "video_view",
  ]);

  await harness.handlers.get("session_shutdown")?.(undefined, harness.context);
  assert.deepEqual(harness.activeTools(), ["read", "edit", "write", "bash"]);
});

test("activates extension tools for API-key OpenAI API models that Codex also serves", async () => {
  const platform = model("openai", "gpt-6.2-sol", "openai-responses");
  const harness = createHarness([], platform);
  harness.context.modelRegistry = routeRegistry({ codexModelIds: [platform.id] });
  await harness.handlers.get("session_start")?.(undefined, harness.context);
  const codexTools = ["read", "apply_patch", "exec_command", "write_stdin", "image_gen.imagegen"];
  assert.deepEqual(harness.activeTools(), codexTools);

  // Codex does not serve the model, so Pi's tools return.
  await harness.select(model("openai", "gpt-4o", "openai-responses"));
  assert.deepEqual(harness.activeTools(), ["read", "edit", "write", "bash"]);

  // Sign in with ChatGPT stays with Pi's adapter and tools.
  harness.context.modelRegistry = routeRegistry({ codexModelIds: [platform.id], oauth: true });
  await harness.select(platform);
  assert.deepEqual(harness.activeTools(), ["read", "edit", "write", "bash"]);

  harness.context.modelRegistry = routeRegistry({ codexModelIds: [platform.id] });
  await harness.select(platform);
  assert.deepEqual(harness.activeTools(), codexTools);
});

test("tree navigation reapplies the tool policy to the restored tools", async () => {
  const harness = createHarness([], codexModel);
  await harness.handlers.get("session_start")?.(undefined, harness.context);
  const codexTools = harness.activeTools();
  // Pi restores the branch's tools and activates registered tools the branch never declared,
  // including the unselected `shell_command` and the disabled `web.run`.
  harness.restoreTools([...codexTools, "shell_command", "web.run"]);
  await harness.handlers.get("session_tree")?.(undefined, harness.context);
  assert.deepEqual(harness.activeTools(), codexTools);

  await harness.select(foreignModel);
  const foreignTools = harness.activeTools();
  harness.restoreTools([...foreignTools, "apply_patch", "exec_command", "image_gen.imagegen"]);
  await harness.handlers.get("session_tree")?.(undefined, harness.context);
  assert.deepEqual(harness.activeTools(), foreignTools);
});

/** A system message entry that declares `names`, as Pi records a session's tools. */
function declaredToolsEntry(names: readonly string[]): SessionEntry {
  return {
    type: "message",
    id: "tools-1",
    parentId: null,
    timestamp: new Date().toISOString(),
    message: {
      role: "system",
      content: "",
      toolsAdded: names.map((name) => ({
        name,
        description: name,
        parameters: { type: "object", properties: {} },
      })),
      timestamp: 1,
    },
  } satisfies SessionEntry;
}

test("a resumed session keeps the Codex command tools that replaced bash", async () => {
  // Pi restores the tools the session declared. They no longer include bash.
  const restored = [
    "read",
    "apply_patch",
    "exec_command",
    "write_stdin",
    "image_gen.imagegen",
    "video_view",
  ];
  const harness = createHarness([declaredToolsEntry(restored)], codexModel, restored);
  await harness.handlers.get("session_start")?.(undefined, harness.context);
  assert.deepEqual(harness.activeTools().toSorted(), restored.toSorted());

  // Leaving Codex gives bash back, as it does in the session that replaced it.
  await harness.select(foreignModel);
  assert.ok(harness.activeTools().includes("bash"), harness.activeTools().join(","));
  assert.ok(!harness.activeTools().includes("exec_command"), harness.activeTools().join(","));
});

test("a resumed session without declared Codex command tools still gets none", async () => {
  const restored = ["read", "exec_command", "write_stdin"];
  const harness = createHarness([declaredToolsEntry(["read"])], codexModel, restored);
  await harness.handlers.get("session_start")?.(undefined, harness.context);
  assert.ok(!harness.activeTools().includes("exec_command"), harness.activeTools().join(","));
  assert.ok(!harness.activeTools().includes("bash"), harness.activeTools().join(","));
});

test("rejects model switches while the active branch contains a native checkpoint", async () => {
  const harness = createHarness([checkpointEntry()], codexModel);
  await harness.handlers.get("session_start")?.(undefined, harness.context);

  await harness.select(foreignModel);

  assert.equal(harness.selectedModel(), codexModel);
  assert.deepEqual(harness.setModelCalls, [codexModel]);
  assert.deepEqual(harness.activeTools(), [
    "read",
    "apply_patch",
    "exec_command",
    "write_stdin",
    "image_gen.imagegen",
    "video_view",
  ]);
  assert.equal(harness.notices.at(-1)?.level, "warning");
  assert.match(harness.notices.at(-1)?.message ?? "", /Model switch rejected/);
});
