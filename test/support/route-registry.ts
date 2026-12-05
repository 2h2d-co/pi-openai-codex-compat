import type { Api, Model } from "@earendil-works/pi-ai";
import type { RouteRegistry } from "../../extensions/openai-codex-compat/compat-route.ts";

/** An `openai` model on the OpenAI API, as Pi's catalog lists it. */
export function platformModel(id = "gpt-test"): Model<Api> {
  return {
    id,
    name: `OpenAI ${id}`,
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
    contextWindow: 100_000,
    maxTokens: 10_000,
    compat: {
      supportsStrictMode: true,
      supportsOpenAIGrammarTools: true,
      supportsExplicitPromptCacheMode: true,
    },
  } satisfies Model<Api>;
}

function codexCatalogModel(id: string): Model<Api> {
  return {
    ...platformModel(id),
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api",
  } satisfies Model<Api>;
}

/**
 * The registry reads that decide a model's route. OpenAI Codex serves `codexModelIds`, and the
 * `openai` provider uses an API key unless `oauth` is set.
 */
export function routeRegistry(
  options: { codexModelIds?: readonly string[]; oauth?: boolean } = {},
): RouteRegistry {
  const codexModelIds = new Set(options.codexModelIds ?? []);
  return {
    find: (provider, id) =>
      provider === "openai-codex" && codexModelIds.has(id) ? codexCatalogModel(id) : undefined,
    isUsingOAuth: () => options.oauth ?? false,
  };
}
