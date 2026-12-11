import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { setTimeout } from "node:timers/promises";
import { spawn } from "node-pty";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { packageArchive } from "./support/package-archive.ts";
import { linkProductionDependencies } from "./support/codex-cli-harness.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
for (const mode of ["regular", "fullscreen"]) {
  test(`packaged settings menu in ${mode} Pi TUI`, { timeout: 30_000 }, async (t) => {
    const temporary = await mkdtemp(join(tmpdir(), "codex-settings-cli-"));
    const agent = join(temporary, "agent");
    await mkdir(agent);
    const archive = await packageArchive(root, temporary, process.env["PI_CODEX_PACKAGE_ARCHIVE"]);
    execFileSync("tar", ["-xzf", archive.path, "-C", temporary]);
    await linkProductionDependencies(join(temporary, "package"));
    await writeFile(
      join(agent, "settings.json"),
      JSON.stringify({
        tuiMode: mode,
        // Pi plays a one-time Radius intro on the first fullscreen start, and it takes the keyboard.
        radiusIntroShown: true,
        quietStartup: true,
        defaultProjectTrust: "never",
        defaultProvider: "openai-codex",
        defaultModel: "gpt-6-astra",
      }),
    );
    const piPackage = join(root, "node_modules/@earendil-works/pi-coding-agent");
    const cli = join(piPackage, "dist/bundle/cli.js");
    // No credentials or provider requests. Keep normal extension loading enabled.
    const manager = SessionManager.create(temporary, join(temporary, "sessions"));
    // Pi defers creation of a session file until its first assistant message.
    manager.appendMessage({
      role: "assistant",
      content: [],
      api: "anthropic-messages",
      provider: "test",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    });
    const sessionFile = manager.getSessionFile();
    assert.ok(sessionFile);
    const launch = () =>
      spawn(process.execPath, [cli, "--session", sessionFile, "-e", join(temporary, "package")], {
        cwd: temporary,
        cols: 120,
        rows: 35,
        name: "xterm-256color",
        env: {
          PATH: process.env["PATH"],
          HOME: temporary,
          TERM: "xterm-256color",
          PI_CODING_AGENT_DIR: agent,
        },
      });
    let terminal = launch();
    let output = "";
    let exited = false;
    const observe = () => {
      terminal.onData((data) => {
        output = (output + data).slice(-50_000);
      });
      terminal.onExit(() => {
        exited = true;
      });
    };
    observe();
    t.after(async () => {
      if (!exited) terminal.kill();
      for (let attempt = 0; attempt < 100 && !exited; attempt++) await setTimeout(10);
      await rm(temporary, { recursive: true, force: true });
    });
    const wait = async (text: string) => {
      for (let attempt = 0; attempt < 500 && !output.includes(text) && !exited; attempt++)
        await setTimeout(20);
      assert.ok(output.includes(text), `Missing ${text}; terminal output:\n${output}`);
    };
    // A heading can arrive before the rows below it, so poll for the row itself.
    const waitMatch = async (pattern: RegExp) => {
      const screen = () => stripVTControlCharacters(output);
      for (let attempt = 0; attempt < 500 && !pattern.test(screen()) && !exited; attempt++)
        await setTimeout(20);
      assert.match(screen(), pattern);
    };
    await wait("No models available");
    terminal.write("/codex-settings\r");
    await wait("Draft changes apply");
    terminal.write("Speed");
    await setTimeout(100);
    terminal.write("\r");
    await wait("Choose a value");
    terminal.write("\u001b[B\u001b[B");
    await setTimeout(100);
    terminal.write("\r");
    await wait("draft change");
    const file = join(agent, "openai-codex-compat.json");
    await assert.rejects(readFile(file), { code: "ENOENT" });
    terminal.write("\t\t\r");
    await wait("Applied to session");
    await assert.rejects(readFile(file), { code: "ENOENT" });
    terminal.write("\u001b");
    await setTimeout(150);
    output = "";
    terminal.write("/codex-settings\r");
    await wait("Session settings shown");
    await waitMatch(/Default speed\s+ultrafast ~/);
    terminal.write("\u001b");
    await setTimeout(150);
    terminal.write("/reload\r");
    await setTimeout(500);
    output = "";
    terminal.write("/codex-settings\r");
    await wait("Session settings shown");
    await waitMatch(/Default speed\s+ultrafast ~/);
    terminal.write("\u001b");
    await setTimeout(150);
    terminal.write("\u0004");
    for (let attempt = 0; attempt < 100 && !exited; attempt++) await setTimeout(20);
    assert.ok(exited);
    output = "";
    exited = false;
    terminal = launch();
    observe();
    await wait("No models available");
    terminal.write("/codex-settings\r");
    await wait("Session settings shown");
    await waitMatch(/Default speed\s+ultrafast ~/);
    await assert.rejects(readFile(file), { code: "ENOENT" });
    terminal.write("\u0013");
    await wait("Saved and applied");
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { speed: "ultrafast" });
    terminal.resize(50, 14);
    await setTimeout(100);
    // Stage Fast as a draft, then discard it with Escape.
    terminal.write("\r");
    await setTimeout(100);
    terminal.write("\u001b[A");
    await setTimeout(100);
    terminal.write("\r");
    await setTimeout(100);
    terminal.write("\u001b");
    await setTimeout(100);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { speed: "ultrafast" });
    terminal.write("\u0004");
    for (let attempt = 0; attempt < 100 && !exited; attempt++) await setTimeout(20);
    assert.ok(exited, "Pi should exit cleanly after the menu closes.");
  });
}
