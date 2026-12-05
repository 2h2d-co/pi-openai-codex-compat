import type { TestContext } from "node:test";
import { calculateCost, type Usage } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readSessionFile, type UsageLedger } from "./usage-log.ts";

type Context = Pick<TestContext, "diagnostic">;
type PricedModel = Parameters<typeof calculateCost>[0];

/** Finds the catalog model of a provider and model ID. */
export type ModelLookup = (provider: string, modelId: string) => PricedModel | undefined;

/** A billed request that Pi recorded no usage for, priced like Pi prices a response. */
export interface OutsideRequest {
  key: string;
  usage: Usage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function emptyCost(): Usage["cost"] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

/**
 * The factor Pi applied to a response over its catalog rates, which carries the request's service
 * tier, such as Fast or Ultrafast.
 */
function tierMultiplier(model: PricedModel, value: unknown): number {
  if (!isRecord(value)) return 1;
  const recorded = isRecord(value["cost"]) ? count(value["cost"]["total"]) : 0;
  const standard = calculateCost(model, {
    input: count(value["input"]),
    output: count(value["output"]),
    cacheRead: count(value["cacheRead"]),
    cacheWrite: count(value["cacheWrite"]),
    totalTokens: 0,
    cost: emptyCost(),
  }).total;
  return recorded > 0 && standard > 0 ? recorded / standard : 1;
}

/**
 * The `generate: false` WebSocket prewarms recorded on a session's responses. Codex and the OpenAI
 * API bill a prewarm's input, but Pi records usage only for the response that follows. The
 * package's `codex_transport_request` diagnostic of kind `prewarm` on that response carries the
 * prewarm's token counts. Each prewarm is priced at Pi's catalog rates times the factor Pi applied
 * to its response.
 */
export function prewarmRequests(
  entries: readonly unknown[],
  models: ModelLookup,
): OutsideRequest[] {
  const requests: OutsideRequest[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || entry["type"] !== "message" || !isRecord(entry["message"])) continue;
    const message = entry["message"];
    const provider = message["provider"];
    const modelId = message["model"];
    const diagnostics = message["diagnostics"];
    if (message["role"] !== "assistant" || !Array.isArray(diagnostics)) continue;
    if (typeof provider !== "string" || typeof modelId !== "string") continue;
    const model = models(provider, modelId);
    for (const diagnostic of diagnostics) {
      if (!isRecord(diagnostic) || diagnostic["type"] !== "codex_transport_request") continue;
      const details = diagnostic["details"];
      if (!isRecord(details) || details["requestKind"] !== "prewarm") continue;
      const tokens = details["usage"];
      if (!isRecord(tokens)) continue;
      const inputTokens = count(tokens["inputTokens"]);
      const cacheRead = count(tokens["cachedTokens"]);
      const cacheWrite = count(tokens["cacheWriteTokens"]);
      const usage: Usage = {
        input: Math.max(0, inputTokens - cacheRead - cacheWrite),
        output: 0,
        cacheRead,
        cacheWrite,
        totalTokens: inputTokens,
        cost: emptyCost(),
      };
      if (model) {
        calculateCost(model, usage);
        const multiplier = tierMultiplier(model, message["usage"]);
        usage.cost.input *= multiplier;
        usage.cost.cacheRead *= multiplier;
        usage.cost.cacheWrite *= multiplier;
        usage.cost.total *= multiplier;
      }
      requests.push({ key: `${provider}/${modelId}`, usage });
    }
  }
  return requests;
}

let catalog: Promise<ModelLookup> | undefined;

/** Pi's built-in model catalog, whose rates Pi records for the tested models. */
function catalogModels(): Promise<ModelLookup> {
  catalog ??= ModelRuntime.create({ modelsPath: null, allowModelNetwork: false }).then(
    (runtime) => (provider, modelId) => runtime.getModel(provider, modelId),
  );
  return catalog;
}

/**
 * Add one test's session entries and the prewarms recorded on its responses. Entries whose IDs
 * are in `seeded` were written before the test started, such as synthetic history, and are not
 * the test's requests.
 */
export async function recordCodexUsage(
  ledger: UsageLedger,
  t: Context,
  entries: readonly unknown[],
  seeded: ReadonlySet<string> = new Set(),
): Promise<void> {
  const requested = entries.filter(
    (entry) => !isRecord(entry) || typeof entry["id"] !== "string" || !seeded.has(entry["id"]),
  );
  ledger.recordEntries(t, requested);
  const models = await catalogModels();
  for (const request of prewarmRequests(requested, models)) {
    ledger.recordRequest(t, request.key, request.usage);
  }
}

/** Add a Pi session file's usage, like {@link recordCodexUsage}. */
export async function recordCodexSessionFile(
  ledger: UsageLedger,
  t: Context,
  file: string,
  seeded?: ReadonlySet<string>,
): Promise<void> {
  await recordCodexUsage(ledger, t, await readSessionFile(file), seeded);
}

interface SessionEntries {
  getEntries: () => readonly { id: string }[];
}

const recorded = new WeakMap<object, Set<SessionEntries>>();

/**
 * Record an in-memory session's usage when the test ends, also when it fails. Each session
 * manager counts once per test, so a resumed session that shares it is not counted twice.
 * Entries the manager held when the test first loaded it are not the test's requests.
 */
export function recordSessionAtEnd(
  ledger: UsageLedger,
  t: Pick<TestContext, "after" | "diagnostic">,
  manager: SessionEntries,
): void {
  const managers = recorded.get(t) ?? new Set<SessionEntries>();
  recorded.set(t, managers);
  if (managers.has(manager)) return;
  managers.add(manager);
  const seeded = new Set(manager.getEntries().map((entry) => entry.id));
  t.after(() => recordCodexUsage(ledger, t, manager.getEntries(), seeded));
}
