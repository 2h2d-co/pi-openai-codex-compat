import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { SuiteContext, TestContext } from "node:test";

/** Tokens and cost of the requests one provider and model served. */
export interface UsageTotals {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Dollars: the billed cost when the provider reports it, otherwise Pi's catalog prices. */
  cost: number;
  /** Whether some cost came from Pi's catalog prices rather than the provider's bill. */
  estimated: boolean;
}

interface RecordedUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  fromProvider: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function recordedUsage(value: unknown): RecordedUsage | undefined {
  if (!isRecord(value)) return undefined;
  const cost = isRecord(value["cost"]) ? value["cost"] : {};
  return {
    input: count(value["input"]),
    output: count(value["output"]),
    cacheRead: count(value["cacheRead"]),
    cacheWrite: count(value["cacheWrite"]),
    cost: count(cost["total"]),
    fromProvider: cost["totalFromProvider"] === true,
  };
}

function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    estimated: false,
  };
}

function addTotals(target: UsageTotals, source: UsageTotals): void {
  target.requests += source.requests;
  target.input += source.input;
  target.output += source.output;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.cost += source.cost;
  target.estimated ||= source.estimated;
}

/**
 * Usage per `provider/model` from the entries of a Pi session file: every response, every
 * compaction summary, and every usage entry, such as cache warming. A compaction is attributed to
 * the model selected when it ran.
 */
export function sessionUsage(entries: readonly unknown[]): Map<string, UsageTotals> {
  const totals = new Map<string, UsageTotals>();
  let current = "unknown";
  const add = (key: string, usage: RecordedUsage | undefined) => {
    if (!usage) return;
    const total = totals.get(key) ?? emptyTotals();
    addTotals(total, {
      requests: 1,
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      cost: usage.cost,
      estimated: !usage.fromProvider,
    });
    totals.set(key, total);
  };
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    if (entry["type"] === "model_change") {
      if (typeof entry["provider"] === "string" && typeof entry["modelId"] === "string") {
        current = `${entry["provider"]}/${entry["modelId"]}`;
      }
    } else if (entry["type"] === "message" && isRecord(entry["message"])) {
      const message = entry["message"];
      if (message["role"] !== "assistant") continue;
      if (typeof message["provider"] === "string" && typeof message["model"] === "string") {
        current = `${message["provider"]}/${message["model"]}`;
      }
      add(current, recordedUsage(message["usage"]));
    } else if (entry["type"] === "compaction") {
      add(current, recordedUsage(entry["usage"]));
    } else if (entry["type"] === "usage") {
      const key =
        typeof entry["provider"] === "string" && typeof entry["model"] === "string"
          ? `${entry["provider"]}/${entry["model"]}`
          : current;
      add(key, recordedUsage(entry["usage"]));
    }
  }
  return totals;
}

/** The provider and model of a `provider/model` key. Model IDs may contain slashes. */
function modelKey(key: string): { provider: string; model: string } {
  const slash = key.indexOf("/");
  return slash < 0
    ? { provider: key, model: "unknown" }
    : { provider: key.slice(0, slash), model: key.slice(slash + 1) };
}

/** The parsed lines of a Pi session file, or none when Pi never wrote it. */
export async function readSessionFile(file: string): Promise<unknown[]> {
  if (!existsSync(file)) return [];
  return (await readFile(file, "utf8"))
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line): unknown[] => {
      try {
        return [JSON.parse(line)];
      } catch (_error) {
        // A run stopped mid-write can leave a partial last line.
        return [];
      }
    });
}

/** One line of tokens and cost, without content. */
export function formatUsage(key: string, totals: UsageTotals): string {
  const tokens = (value: number) => value.toLocaleString("en-US");
  return (
    `${key}: ${totals.requests} requests, ${tokens(totals.input)} input, ` +
    `${tokens(totals.cacheWrite)} cache-write, ${tokens(totals.cacheRead)} cache-read, and ` +
    `${tokens(totals.output)} output tokens, $${totals.cost.toFixed(4)}` +
    (totals.estimated ? " at Pi's catalog prices" : " billed")
  );
}

/**
 * Collects the usage of every live test and reports it per test and per run. Subscription logins,
 * such as Pi's `anthropic` and `openai-codex` OAuth, are not billed per token; their cost is what
 * the same requests cost at API prices.
 */
export class UsageLedger {
  readonly #totals = new Map<string, UsageTotals>();

  /** Add one test's session file and report its usage as test diagnostics. */
  async record(t: Pick<TestContext, "diagnostic">, sessionFile: string): Promise<void> {
    this.recordEntries(t, await readSessionFile(sessionFile));
  }

  /** Add one test's session entries, such as an in-memory session's, and report their usage. */
  recordEntries(t: Pick<TestContext, "diagnostic">, entries: readonly unknown[]): void {
    this.#add(t, sessionUsage(entries), "Usage");
  }

  /**
   * Add one request made outside a session, such as a replayed request, from a Pi usage record
   * whose cost is filled in.
   */
  recordRequest(t: Pick<TestContext, "diagnostic">, key: string, usage: unknown): void {
    this.#add(
      t,
      sessionUsage([{ type: "usage", kind: "request", ...modelKey(key), usage }]),
      "Usage outside the session",
    );
  }

  #add(t: Pick<TestContext, "diagnostic">, usage: Map<string, UsageTotals>, label: string): void {
    for (const [key, totals] of usage) {
      t.diagnostic(`${label}: ${formatUsage(key, totals)}.`);
      const total = this.#totals.get(key) ?? emptyTotals();
      addTotals(total, totals);
      this.#totals.set(key, total);
    }
  }

  /** The run's usage per provider and model, and its total cost. */
  summary(): string[] {
    const keys = [...this.#totals.keys()].sort();
    if (keys.length === 0) return [];
    const lines = keys.flatMap((key) => {
      const totals = this.#totals.get(key);
      return totals ? [`Run usage: ${formatUsage(key, totals)}.`] : [];
    });
    const cost = keys.reduce((sum, key) => sum + (this.#totals.get(key)?.cost ?? 0), 0);
    const providers = new Map<string, number>();
    for (const key of keys) {
      const provider = key.split("/", 1)[0] ?? key;
      providers.set(provider, (providers.get(provider) ?? 0) + (this.#totals.get(key)?.cost ?? 0));
    }
    for (const [provider, providerCost] of [...providers].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`Run cost for ${provider}: $${providerCost.toFixed(4)}.`);
    }
    lines.push(`Run cost: $${cost.toFixed(4)}.`);
    return lines;
  }

  /**
   * Report the run summary from the file's root `after` hook, whose context is a test context in
   * the TAP and spec reporters.
   */
  report(context: SuiteContext | TestContext): void {
    for (const line of this.summary()) {
      if ("diagnostic" in context) context.diagnostic(line);
      else console.log(`# ${line}`);
    }
  }
}
