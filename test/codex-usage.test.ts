import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { prewarmRequests, recordCodexUsage, recordSessionAtEnd } from "./support/codex-usage.ts";
import { UsageLedger } from "./support/usage-log.ts";

/** A catalog model with fixed rates, so the expected costs do not follow catalog updates. */
async function pricedModel() {
  const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false });
  const model = runtime.getModel("openai-codex", "gpt-6.2-sol");
  assert.ok(model);
  return { ...model, cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } };
}

function usage(input: number, output: number, cacheRead: number, total: number) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    totalTokens: input + output + cacheRead,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
  };
}

function prewarm(inputTokens: number, cachedTokens: number, cacheWriteTokens = 0) {
  return {
    type: "codex_transport_request",
    timestamp: 0,
    details: {
      requestKind: "prewarm",
      usage: { inputTokens, cachedTokens, cacheWriteTokens },
    },
  };
}

function response(id: string, cost: number, diagnostics: unknown[]) {
  return {
    type: "message",
    id,
    message: {
      role: "assistant",
      provider: "openai-codex",
      model: "gpt-6.2-sol",
      // 1,000,000 input and 100,000 output tokens cost $3 at the catalog rates.
      usage: usage(1_000_000, 100_000, 0, cost),
      diagnostics,
    },
  };
}

test("prewarms are priced at catalog rates times the factor Pi applied to their response", async () => {
  const model = await pricedModel();
  const entries = [
    response("a", 3, [prewarm(1_000_000, 400_000, 100_000)]),
    // Fast doubles the response's catalog cost, so its prewarm costs double too.
    response("b", 6, [
      prewarm(1_000_000, 0),
      { type: "codex_transport_request", details: { requestKind: "turn", usage: {} } },
    ]),
    // A prewarm without usage, a user message, and an unknown model add no priced request.
    response("c", 3, [{ type: "codex_transport_request", details: { requestKind: "prewarm" } }]),
    { type: "message", message: { role: "user", content: "hi" } },
  ];
  const requests = prewarmRequests(entries, (provider, modelId) =>
    provider === "openai-codex" && modelId === "gpt-6.2-sol" ? model : undefined,
  );
  assert.equal(requests.length, 2);
  const [standard, fast] = requests;
  assert.equal(standard?.key, "openai-codex/gpt-6.2-sol");
  assert.deepEqual(
    {
      input: standard?.usage.input,
      output: standard?.usage.output,
      cacheRead: standard?.usage.cacheRead,
      cacheWrite: standard?.usage.cacheWrite,
      totalTokens: standard?.usage.totalTokens,
    },
    { input: 500_000, output: 0, cacheRead: 400_000, cacheWrite: 100_000, totalTokens: 1_000_000 },
  );
  // 500,000 input at $2, 400,000 cache-read at $0.10, and 100,000 cache-write at $2.50 per million.
  assert.equal(standard?.usage.cost.total.toFixed(4), "1.2900");
  assert.equal(fast?.usage.cost.total.toFixed(4), "4.0000");
  assert.equal(prewarmRequests(entries, () => undefined)[0]?.usage.cost.total, 0);
});

test("seeded history is left out and prewarms count outside the session", async () => {
  const diagnostics: string[] = [];
  const context = { diagnostic: (message: string) => diagnostics.push(message) };
  const ledger = new UsageLedger();
  const seeded = {
    type: "message",
    id: "seeded",
    message: {
      role: "assistant",
      provider: "radius",
      model: "other-model",
      usage: usage(0, 0, 0, 0),
    },
  };
  await recordCodexUsage(
    ledger,
    context,
    [seeded, response("a", 3, [prewarm(1_000, 0)])],
    new Set(["seeded"]),
  );
  assert.equal(diagnostics.length, 2);
  assert.match(diagnostics[0] ?? "", /^Usage: openai-codex\/gpt-6\.2-sol: 1 requests, /);
  assert.match(
    diagnostics[1] ?? "",
    /^Usage outside the session: openai-codex\/gpt-6\.2-sol: 1 requests, 1,000 input, /,
  );
  assert.doesNotMatch(diagnostics.join("\n"), /radius/);
});

test("a session manager shared by a resumed session counts once per test", async () => {
  const hooks: Array<() => unknown> = [];
  const diagnostics: string[] = [];
  const context = {
    after: (hook: () => unknown) => {
      hooks.push(hook);
    },
    diagnostic: (message: string) => {
      diagnostics.push(message);
    },
  };
  const entries: Array<{ id: string; type: string; message?: unknown }> = [
    { id: "seeded", type: "message", message: { role: "assistant", usage: usage(5, 5, 0, 1) } },
  ];
  const manager = { getEntries: () => entries };
  const ledger = new UsageLedger();
  recordSessionAtEnd(ledger, context, manager);
  recordSessionAtEnd(ledger, context, manager);
  entries.push(response("a", 3, []));
  assert.equal(hooks.length, 1);
  for (const hook of hooks) await hook();
  assert.deepEqual(ledger.summary().at(-1), "Run cost: $3.0000.");
  assert.equal(diagnostics.length, 1);
});
