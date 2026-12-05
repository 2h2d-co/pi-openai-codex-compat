import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { formatUsage, readSessionFile, sessionUsage, UsageLedger } from "./support/usage-log.ts";

function usage(input: number, output: number, cost: number, fromProvider?: boolean) {
  return {
    input,
    output,
    cacheRead: input * 10,
    cacheWrite: input * 2,
    totalTokens: input * 13 + output,
    cost: {
      total: cost,
      ...(fromProvider === undefined ? {} : { totalFromProvider: fromProvider }),
    },
  };
}

const ENTRIES: unknown[] = [
  { type: "session", version: 3 },
  { type: "model_change", provider: "anthropic-api", modelId: "claude-opus-5-5" },
  { type: "message", message: { role: "user", content: "hi" } },
  {
    type: "message",
    message: {
      role: "assistant",
      provider: "anthropic-api",
      model: "claude-opus-5-5",
      usage: usage(10, 5, 0.25),
    },
  },
  // A compaction summary counts for the model selected when it ran.
  { type: "compaction", summary: "s", usage: usage(20, 7, 0.5) },
  // Pi's own compaction without recorded usage adds no request.
  { type: "compaction", summary: "s" },
  { type: "model_change", provider: "openai", modelId: "gpt-6.2-sol" },
  // A usage entry names its own model, such as cache warming.
  {
    type: "usage",
    kind: "cache_warm",
    provider: "anthropic-api",
    model: "claude-opus-5-5",
    usage: usage(1, 0, 0.01),
  },
  {
    type: "message",
    message: {
      role: "assistant",
      provider: "openai",
      model: "gpt-6.2-sol",
      usage: usage(3, 2, 0.1, true),
    },
  },
];

test("session usage counts responses, compaction summaries, and usage entries per model", () => {
  const totals = sessionUsage(ENTRIES);
  assert.deepEqual([...totals.keys()], ["anthropic-api/claude-opus-5-5", "openai/gpt-6.2-sol"]);
  const claude = totals.get("anthropic-api/claude-opus-5-5");
  assert.ok(claude);
  assert.equal(claude.requests, 3);
  assert.equal(claude.input, 31);
  assert.equal(claude.output, 12);
  assert.equal(claude.cacheRead, 310);
  assert.equal(claude.cacheWrite, 62);
  assert.equal(claude.cost.toFixed(2), "0.76");
  assert.equal(claude.estimated, true);
  const gpt = totals.get("openai/gpt-6.2-sol");
  assert.deepEqual(gpt, {
    requests: 1,
    input: 3,
    output: 2,
    cacheRead: 30,
    cacheWrite: 6,
    cost: 0.1,
    estimated: false,
  });
  assert.equal(
    formatUsage("openai/gpt-6.2-sol", gpt),
    "openai/gpt-6.2-sol: 1 requests, 3 input, 6 cache-write, 30 cache-read, and 2 output tokens, $0.1000 billed",
  );
});

test("session files are read line by line, skipping a partial last line", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-openai-codex-compat-usage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "session.jsonl");
  assert.deepEqual(await readSessionFile(file), []);
  await writeFile(
    file,
    `${ENTRIES.map((entry) => JSON.stringify(entry)).join("\n")}\n{"type":"mes`,
  );
  assert.equal((await readSessionFile(file)).length, ENTRIES.length);
});

test("the ledger reports each test and the run per model and provider", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-openai-codex-compat-usage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "session.jsonl");
  await writeFile(file, ENTRIES.map((entry) => JSON.stringify(entry)).join("\n"));
  const diagnostics: string[] = [];
  const context = { diagnostic: (message: string) => diagnostics.push(message) };
  const ledger = new UsageLedger();
  await ledger.record(context, file);
  await ledger.record(context, file);
  assert.deepEqual(diagnostics, [
    "Usage: anthropic-api/claude-opus-5-5: 3 requests, 31 input, 62 cache-write, 310 cache-read, and 12 output tokens, $0.7600 at Pi's catalog prices.",
    "Usage: openai/gpt-6.2-sol: 1 requests, 3 input, 6 cache-write, 30 cache-read, and 2 output tokens, $0.1000 billed.",
    "Usage: anthropic-api/claude-opus-5-5: 3 requests, 31 input, 62 cache-write, 310 cache-read, and 12 output tokens, $0.7600 at Pi's catalog prices.",
    "Usage: openai/gpt-6.2-sol: 1 requests, 3 input, 6 cache-write, 30 cache-read, and 2 output tokens, $0.1000 billed.",
  ]);
  assert.deepEqual(ledger.summary(), [
    "Run usage: anthropic-api/claude-opus-5-5: 6 requests, 62 input, 124 cache-write, 620 cache-read, and 24 output tokens, $1.5200 at Pi's catalog prices.",
    "Run usage: openai/gpt-6.2-sol: 2 requests, 6 input, 12 cache-write, 60 cache-read, and 4 output tokens, $0.2000 billed.",
    "Run cost for anthropic-api: $1.5200.",
    "Run cost for openai: $0.2000.",
    "Run cost: $1.7200.",
  ]);
  assert.deepEqual(new UsageLedger().summary(), []);
});

test("requests outside a session and in-memory entries count toward the run", () => {
  const diagnostics: string[] = [];
  const context = { diagnostic: (message: string) => diagnostics.push(message) };
  const ledger = new UsageLedger();
  ledger.recordEntries(context, ENTRIES.slice(0, 5));
  ledger.recordRequest(context, "anthropic/claude-opus-5-5", usage(4, 1, 0.04));
  assert.deepEqual(diagnostics, [
    "Usage: anthropic-api/claude-opus-5-5: 2 requests, 30 input, 60 cache-write, 300 cache-read, and 12 output tokens, $0.7500 at Pi's catalog prices.",
    "Usage outside the session: anthropic/claude-opus-5-5: 1 requests, 4 input, 8 cache-write, 40 cache-read, and 1 output tokens, $0.0400 at Pi's catalog prices.",
  ]);
  assert.deepEqual(ledger.summary().slice(-3), [
    "Run cost for anthropic: $0.0400.",
    "Run cost for anthropic-api: $0.7500.",
    "Run cost: $0.7900.",
  ]);
});
