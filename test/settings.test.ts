import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getKeybindings, type Component } from "@earendil-works/pi-tui";
import { initTheme, SessionManager } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  CONFIG_ENVIRONMENT_VARIABLES,
  CONFIG_FILE,
  DEFAULT_CONFIG,
} from "../extensions/openai-codex-compat/config.ts";
import registerCodexSettings, {
  settingFields,
  loadSessionConfig,
  SESSION_SETTINGS_TYPE,
  speedNote,
  type CodexSettingsContext,
  type CodexSettingsHandler,
} from "../extensions/openai-codex-compat/settings-pane.ts";
import { footerModel, footerSettingLabels } from "../extensions/openai-codex-compat/footer.ts";
import { platformModel, routeRegistry } from "./support/route-registry.ts";
import { routeServiceTiers } from "../extensions/openai-codex-compat/service-tier.ts";
import {
  setApplyPatchEnabled,
  setCodexCommandTool,
  syncCodexTools,
  type CodexToolActivationApi,
} from "../extensions/openai-codex-compat/tools.ts";

test("Codex settings stage edits, block command-session loss, and persist only changes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "codex-settings-"));
  const previous = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
  await mkdir(join(root, "agent"));
  t.after(async () => {
    if (previous === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = previous;
    await rm(root, { recursive: true, force: true });
  });
  initTheme("dark", false);
  let current = { ...DEFAULT_CONFIG };
  let command: CodexSettingsHandler | undefined;
  let component: Component | undefined;
  const manager = SessionManager.inMemory(root);
  let processes = true;
  let report: (text: string) => void = () => {};
  registerCodexSettings(
    {
      appendEntry: (type, data) => {
        manager.appendCustomEntry(type, data);
      },
      registerCommand: (_name, entry) => {
        command = entry.handler;
      },
    },
    {
      getConfig: () => current,
      serviceTiers: () => undefined,
      hasPersistentSessions: () => processes,
      onChange: (config) => {
        current = config;
      },
    },
  );
  let opened: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const ctx: CodexSettingsContext = {
    cwd: root,
    mode: "tui",
    model: undefined,
    modelRegistry: routeRegistry(),
    sessionManager: manager,
    isProjectTrusted: () => false,
    isIdle: () => true,
    waitForIdle: async () => {},
    ui: {
      notify: (message) => assert.fail(message),
      custom: (factory) =>
        new Promise((resolve) => {
          component = factory(
            {
              requestRender: () => {
                report(component?.render(160).join("\n") ?? "");
              },
            },
            { fg: (_color, text) => text, bold: (text) => text },
            getKeybindings(),
            resolve,
          );
          component.render(160);
          opened();
        }),
    },
  };
  assert.ok(command);
  const pending = command("", ctx);
  await ready;
  assert.ok(component);
  component.handleInput?.("Command tool");
  component.handleInput?.("\r");
  component.handleInput?.("\u001b[B");
  component.handleInput?.("\r");
  assert.equal(current.shellTool, "unified_exec");
  const blocked = new Promise<void>((resolve) => {
    report = (text) => {
      if (text.includes("Collect pending output with write_stdin")) resolve();
    };
  });
  component.handleInput?.("\t");
  component.handleInput?.("\t");
  component.handleInput?.("\r");
  await blocked;
  assert.equal(current.shellTool, "unified_exec");
  await assert.rejects(readFile(join(root, "agent", CONFIG_FILE)), { code: "ENOENT" });
  const blockedSave = new Promise<void>((resolve) => {
    report = (text) => {
      if (text.includes("Collect pending output with write_stdin")) resolve();
    };
  });
  component.handleInput?.("\u0013");
  await blockedSave;
  processes = false;
  const applied = new Promise<void>((resolve) => {
    report = (text) => {
      if (text.includes("Applied to session")) resolve();
    };
  });
  component.handleInput?.("\r");
  await applied;
  assert.equal(current.shellTool, "shell_command");
  await assert.rejects(readFile(join(root, "agent", CONFIG_FILE)), { code: "ENOENT" });
  component.handleInput?.("\u001b");
  await pending;
  current = loadSessionConfig(ctx);
  assert.equal(current.shellTool, "shell_command");
  const variable = CONFIG_ENVIRONMENT_VARIABLES.shellTool;
  const originalOverride = process.env[variable];
  try {
    process.env[variable] = "unified_exec";
    assert.equal(loadSessionConfig(ctx).shellTool, "unified_exec");
  } finally {
    if (originalOverride === undefined) delete process.env[variable];
    else process.env[variable] = originalOverride;
  }
  const reopened = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const pendingReopen = command("", ctx);
  await reopened;
  component.handleInput?.("Command tool");
  assert.match(component.render(160).join("\n"), /Command tool\s+shell_command ~/);
  const saved = new Promise<void>((resolve) => {
    report = (text) => {
      if (text.includes("Saved and applied")) resolve();
    };
  });
  component.handleInput?.("\u0013");
  await saved;
  assert.equal(current.shellTool, "shell_command");
  const data: unknown = JSON.parse(await readFile(join(root, "agent", CONFIG_FILE), "utf8"));
  assert.deepEqual(data, { shellTool: "shell_command" });
  component.handleInput?.("\u001b");
  await pendingReopen;
  manager.newSession();
  current = loadSessionConfig(ctx);
  const restarted = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const pendingRestart = command("", ctx);
  await restarted;
  component.handleInput?.("Command tool");
  assert.match(component.render(160).join("\n"), /Command tool\s+shell_command/);
  assert.doesNotMatch(component.render(160).join("\n"), /shell_command ~/);
  component.handleInput?.("\u0013");
  assert.deepEqual(JSON.parse(await readFile(join(root, "agent", CONFIG_FILE), "utf8")), {
    shellTool: "shell_command",
  });
  component.handleInput?.("\u001b");
  await pendingRestart;
});

test("every configuration key has an editor without stale model lists", () => {
  assert.deepEqual(
    settingFields.map((field) => field.id).sort(),
    Object.keys(CONFIG_ENVIRONMENT_VARIABLES).sort(),
  );
  assert.equal(
    settingFields.find((field) => field.id === "autoCompactAtPercent")?.number?.integer,
    undefined,
  );
  assert.deepEqual(
    footerSettingLabels(
      {
        ...DEFAULT_CONFIG,
        speed: "fast",
        textVerbosity: "high",
        reasoningSummary: "detailed",
      },
      "gpt-test",
      new Set(["priority"]),
    ),
    ["fast", "verbosity high", "summary detailed"],
  );
  // The footer shows the tier requests to the model use: the account's catalog must list it, and
  // a speedByModel entry replaces the default speed.
  const ultrafast = { ...DEFAULT_CONFIG, speed: "ultrafast" } as const;
  const both = new Set(["priority", "ultrafast"]);
  const fastOnly = new Set(["priority"]);
  assert.deepEqual(footerSettingLabels(ultrafast, "gpt-6.2-sol", both), ["ultrafast"]);
  assert.deepEqual(footerSettingLabels(ultrafast, "gpt-6.2-astra", fastOnly), []);
  // Without a catalog, Fast stays and Ultrafast waits for the catalog, as in the Codex CLI.
  assert.deepEqual(footerSettingLabels(ultrafast, "gpt-6.2-sol", undefined), []);
  assert.deepEqual(
    footerSettingLabels({ ...DEFAULT_CONFIG, speed: "fast" }, "gpt-test", undefined),
    ["fast"],
  );
  assert.deepEqual(
    footerSettingLabels({ ...DEFAULT_CONFIG, speed: "fast" }, "gpt-test", new Set()),
    [],
  );
  const overrides = {
    ...DEFAULT_CONFIG,
    speed: "ultrafast",
    speedByModel: { "gpt-6.2-astra": "fast", "gpt-6.2-sol": "standard" },
  } as const;
  assert.deepEqual(footerSettingLabels(overrides, "gpt-6.2-astra", fastOnly), ["fast"]);
  assert.deepEqual(footerSettingLabels(overrides, "gpt-6.2-sol", both), []);
  assert.deepEqual(footerSettingLabels(overrides, "gpt-6.1-sol", both), ["ultrafast"]);
  assert.equal(
    footerModel(model, "high", DEFAULT_CONFIG, () => undefined, "codex")?.id,
    "gpt-test",
  );
});

const model = {
  id: "gpt-test",
  name: "GPT Test",
  api: "openai-codex-responses",
  provider: "openai-codex",
  baseUrl: "https://example.test",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 10_000,
} satisfies Model<Api>;

test("uses apply_patch instead of Pi's active edit and write tools", () => {
  let active = ["read", "edit", "write"];
  const pi: CodexToolActivationApi = {
    getActiveTools: () => active,
    setActiveTools(names) {
      active = names;
    },
  };
  setApplyPatchEnabled(pi, true);
  assert.deepEqual(active, ["read", "apply_patch"]);
  setApplyPatchEnabled(pi, true);
  assert.deepEqual(active, ["read", "apply_patch"]);
  setApplyPatchEnabled(pi, false);
  assert.deepEqual(active, ["read", "edit", "write"]);
});

test("does not restore Pi edit tools that were inactive before apply_patch", () => {
  let active = ["read"];
  const pi: CodexToolActivationApi = {
    getActiveTools: () => active,
    setActiveTools(names) {
      active = names;
    },
  };
  setApplyPatchEnabled(pi, true);
  assert.deepEqual(active, ["read", "apply_patch"]);
  setApplyPatchEnabled(pi, false);
  assert.deepEqual(active, ["read"]);
});

test("replaces only an active Pi bash tool with the selected Codex command family", () => {
  let active = ["read", "bash", "exec_command", "write_stdin", "shell_command"];
  const pi: CodexToolActivationApi = {
    getActiveTools: () => active,
    setActiveTools(names) {
      active = names;
    },
  };
  assert.equal(setCodexCommandTool(pi, "unified_exec"), true);
  assert.deepEqual(active, ["read", "exec_command", "write_stdin"]);
  assert.equal(setCodexCommandTool(pi, "shell_command"), false);
  assert.deepEqual(active, ["read", "shell_command"]);
  assert.equal(setCodexCommandTool(pi, undefined), false);
  assert.deepEqual(active, ["read", "bash"]);
});

test("does not bypass a Pi session that started without bash", () => {
  let active = ["read", "exec_command", "write_stdin", "shell_command"];
  const pi: CodexToolActivationApi = {
    getActiveTools: () => active,
    setActiveTools(names) {
      active = names;
    },
  };
  assert.equal(setCodexCommandTool(pi, "unified_exec"), false);
  assert.deepEqual(active, ["read"]);
  setCodexCommandTool(pi, undefined);
  assert.deepEqual(active, ["read"]);
});

test("keeps the Codex command tools of a resumed session whose bash was replaced", () => {
  let active = ["read", "exec_command", "write_stdin"];
  const pi: CodexToolActivationApi = {
    getActiveTools: () => active,
    setActiveTools(names) {
      active = names;
    },
  };
  assert.equal(setCodexCommandTool(pi, "unified_exec", true), true);
  assert.deepEqual(active, ["read", "exec_command", "write_stdin"]);
  setCodexCommandTool(pi, undefined);
  assert.deepEqual(active, ["read", "bash"]);
});

test("toggles image_gen.imagegen and web.run independently on Codex models", () => {
  let active = ["read", "edit", "write"];
  const pi: CodexToolActivationApi = {
    getActiveTools: () => active,
    setActiveTools(names) {
      active = names;
    },
  };
  syncCodexTools(pi, "codex", {
    ...DEFAULT_CONFIG,
    applyPatch: false,
    imageGeneration: true,
    videoView: false,
    webRun: false,
  });
  assert.deepEqual(active, ["read", "edit", "write", "image_gen.imagegen"]);
  for (const webSearch of ["cached", "disabled"] as const) {
    syncCodexTools(pi, "codex", {
      ...DEFAULT_CONFIG,
      applyPatch: false,
      imageGeneration: false,
      videoView: false,
      webRun: true,
      webSearch,
    });
    assert.deepEqual(active, ["read", "edit", "write", "web.run"]);
  }
});

test("activates video_view only with a ChatGPT login", () => {
  let active = ["read"];
  const pi: CodexToolActivationApi = {
    getActiveTools: () => active,
    setActiveTools(names) {
      active = names;
    },
  };
  const config = { ...DEFAULT_CONFIG, applyPatch: false, imageGeneration: false };
  syncCodexTools(pi, "codex", config);
  assert.deepEqual(active, ["read", "video_view"]);
  // The OpenAI API has no hosted video viewer, and other providers never get the tool.
  syncCodexTools(pi, "platform", config);
  assert.deepEqual(active, ["read"]);
  syncCodexTools(pi, "codex", { ...config, videoView: false });
  assert.deepEqual(active, ["read"]);
  syncCodexTools(pi, undefined, config);
  assert.deepEqual(active, ["read"]);
});

test("a session saved with the removed reasoningMode and fastMode settings resumes with its other settings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "codex-settings-stale-"));
  const previous = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
  await mkdir(join(root, "agent"));
  t.after(async () => {
    if (previous === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = previous;
    await rm(root, { recursive: true, force: true });
  });
  const manager = SessionManager.inMemory(root);
  const hash = "b".repeat(64);
  // The record shape 0.0.18 wrote after "Apply to session", including reasoningMode, and
  // fastMode, which speed replaced.
  const { speed: _speed, ...earlierDefaults } = DEFAULT_CONFIG;
  manager.appendCustomEntry(SESSION_SETTINGS_TYPE, {
    version: 1,
    sessionId: manager.getSessionId(),
    values: { ...earlierDefaults, fastMode: true, reasoningMode: "pro", textVerbosity: "high" },
    changes: { fastMode: [true], reasoningMode: ["pro"], textVerbosity: ["high"] },
    file: join(root, "agent", CONFIG_FILE),
    observed: {
      fastMode: [hash, hash],
      reasoningMode: [hash, hash],
      textVerbosity: [hash, hash],
    },
  });
  const config = loadSessionConfig({
    cwd: root,
    isProjectTrusted: () => false,
    sessionManager: manager,
  });
  assert.equal(config.textVerbosity, "high");
  assert.equal(config.speed, "standard");
  assert.equal(Object.hasOwn(config, "fastMode"), false);
  assert.equal(Object.hasOwn(config, "reasoningMode"), false);
});

test("the Default speed row edits only the default and keeps speedByModel from the JSON file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "codex-settings-speed-"));
  const previous = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = join(root, "agent");
  await mkdir(join(root, "agent"));
  t.after(async () => {
    if (previous === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = previous;
    await rm(root, { recursive: true, force: true });
  });
  const file = join(root, "agent", CONFIG_FILE);
  const speedByModel = { "gpt-6.2-astra": "standard", "gpt-6.2-sol": "ultrafast" };
  await writeFile(file, JSON.stringify({ speed: "fast", speedByModel }));
  initTheme("dark", false);
  const astra = { ...model, id: "gpt-6.2-astra" };
  const manager = SessionManager.inMemory(root);
  let command: CodexSettingsHandler | undefined;
  let component: Component | undefined;
  let report: (text: string) => void = () => {};
  let opened: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const ctx: CodexSettingsContext = {
    cwd: root,
    mode: "tui",
    model: astra,
    modelRegistry: {
      ...routeRegistry(),
      find: (_provider, id) => (id === astra.id ? astra : undefined),
    },
    sessionManager: manager,
    isProjectTrusted: () => false,
    isIdle: () => true,
    waitForIdle: async () => {},
    ui: {
      notify: (message) => assert.fail(message),
      custom: (factory) =>
        new Promise((resolve) => {
          component = factory(
            {
              requestRender: () => {
                report(component?.render(160).join("\n") ?? "");
              },
            },
            { fg: (_color, text) => text, bold: (text) => text },
            getKeybindings(),
            resolve,
          );
          component.render(160);
          opened();
        }),
    },
  };
  let current = loadSessionConfig(ctx);
  assert.equal(current.speed, "fast");
  assert.deepEqual(current.speedByModel, speedByModel);
  registerCodexSettings(
    {
      appendEntry: (type, data) => {
        manager.appendCustomEntry(type, data);
      },
      registerCommand: (_name, entry) => {
        command = entry.handler;
      },
    },
    {
      getConfig: () => current,
      serviceTiers: (selected) =>
        selected.id === "gpt-6.2-astra" ? new Set(["priority"]) : undefined,
      onChange: (config) => {
        current = config;
      },
    },
  );
  assert.ok(command);
  const pending = command("", ctx);
  await ready;
  assert.ok(component);
  component.handleInput?.("Default speed");
  const screen = component.render(160).join("\n");
  assert.match(screen, /Default speed\s+fast/);
  // The selected model's own entry decides its speed, so the row says so.
  assert.match(screen, /gpt-6\.2-astra uses its speedByModel value, standard\./);
  component.handleInput?.("\r");
  component.handleInput?.("\u001b[B");
  component.handleInput?.("\r");
  const applied = new Promise<void>((resolve) => {
    report = (text) => {
      if (text.includes("Applied to session")) resolve();
    };
  });
  component.handleInput?.("\t");
  component.handleInput?.("\t");
  component.handleInput?.("\r");
  await applied;
  assert.equal(current.speed, "ultrafast");
  assert.deepEqual(current.speedByModel, speedByModel);
  const saved = new Promise<void>((resolve) => {
    report = (text) => {
      if (text.includes("Saved and applied")) resolve();
    };
  });
  component.handleInput?.("\u0013");
  await saved;
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { speed: "ultrafast", speedByModel });
  assert.deepEqual(current.speedByModel, speedByModel);
  component.handleInput?.("\u001b");
  await pending;
  const reloaded = loadSessionConfig(ctx);
  assert.equal(reloaded.speed, "ultrafast");
  assert.deepEqual(reloaded.speedByModel, speedByModel);
});

test("describes OpenAI API speeds and shows them in the footer", () => {
  const config = { ...DEFAULT_CONFIG, speed: "ultrafast" } as const;
  const tiers = (modelId: string) =>
    routeServiceTiers(platformModel(modelId), () => assert.fail("Codex catalog read"));
  assert.equal(
    speedNote(config, "gpt-6-luna", tiers("gpt-6-luna"), "platform"),
    "The OpenAI API does not offer Ultrafast for gpt-6-luna, so it runs at Standard. ",
  );
  assert.equal(
    speedNote(config, "gpt-6.3-astra", tiers("gpt-6.3-astra"), "platform"),
    "The OpenAI API does not offer Ultrafast for gpt-6.3-astra, so it runs at Standard. ",
  );
  assert.equal(
    speedNote({ ...config, speed: "fast" }, "gpt-6.3-astra", tiers("gpt-6.3-astra"), "platform"),
    "",
  );
  assert.equal(speedNote(config, "gpt-6.2-sol", tiers("gpt-6.2-sol"), "platform"), "");
  const lookup = (selected: { id: string; provider: string }) => tiers(selected.id);
  assert.equal(
    footerModel(platformModel("gpt-6.2-sol"), "high", config, lookup, "platform")?.id,
    "gpt-6.2-sol • high • ultrafast",
  );
  assert.equal(
    footerModel(platformModel("gpt-6-luna"), "high", config, lookup, "platform")?.id,
    "gpt-6-luna",
  );
  assert.equal(
    footerModel(platformModel("gpt-6.2-sol"), "high", config, lookup, undefined)?.id,
    "gpt-6.2-sol",
  );
});
