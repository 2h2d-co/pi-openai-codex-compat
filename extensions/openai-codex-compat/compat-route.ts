import { createHash } from "node:crypto";
import { hasApi, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX_API, CODEX_PROVIDER, PLATFORM_API, PLATFORM_PROVIDER } from "./codex-identifiers.ts";

/**
 * How a supported model is reached. `codex` is an `openai-codex` model with a ChatGPT login.
 * `platform` is an `openai` model with an OpenAI API key: the same model on the OpenAI API, which
 * takes the Codex request protocol at `api.openai.com`.
 */
export type CompatRoute = "codex" | "platform";

/** The registry reads that decide whether the package supports a selected model. */
export type RouteRegistry = Pick<ExtensionContext["modelRegistry"], "find" | "isUsingOAuth">;

/** The model registry of an extension context. */
export type RouteContext = { modelRegistry: RouteRegistry };

/** Whether a credential is an OpenAI API key, as Pi AI's `openai` adapter decides. */
export function isOpenAIApiKey(apiKey: string | undefined): apiKey is string {
  return apiKey !== undefined && apiKey.startsWith("sk-");
}

/** Whether OpenAI Codex also serves an `openai` model. The package supports only those models. */
export function isCodexServedPlatformModel(
  model: Model<Api> | undefined,
  registry: Pick<RouteRegistry, "find">,
): model is Model<Api> {
  return (
    model !== undefined &&
    model.provider === PLATFORM_PROVIDER &&
    hasApi(model, PLATFORM_API) &&
    registry.find(CODEX_PROVIDER, model.id) !== undefined
  );
}

/**
 * The route of a model the package supports, or `undefined` for every other model. An `openai`
 * model is supported only with an API key: Pi's own adapter keeps serving Sign in with ChatGPT.
 */
export function compatRoute(
  model: Model<Api> | undefined,
  registry: RouteRegistry,
): CompatRoute | undefined {
  if (model === undefined) return undefined;
  if (model.provider === CODEX_PROVIDER && hasApi(model, CODEX_API)) return "codex";
  if (isCodexServedPlatformModel(model, registry) && !registry.isUsingOAuth(model)) {
    return "platform";
  }
  return undefined;
}

/** The selected model when the package supports it. */
export function compatModel(
  model: Model<Api> | undefined,
  registry: RouteRegistry,
): Model<Api> | undefined {
  return compatRoute(model, registry) === undefined ? undefined : model;
}

/**
 * The route of a model whose request already reached the package's provider. The provider
 * wrapper hands only API-key requests for Codex-served `openai` models to the package, so the
 * provider alone decides the route here.
 */
export function requestRoute(model: Pick<Model<Api>, "provider">): CompatRoute {
  return model.provider === PLATFORM_PROVIDER ? "platform" : "codex";
}

/** The service name in notices. */
export function routeLabel(route: CompatRoute): string {
  return route === "platform" ? "OpenAI API" : "OpenAI Codex";
}

/**
 * The identity of an OpenAI API key, for connection pools and diagnostics. Codex requests use
 * the ChatGPT account id instead.
 */
export function apiKeyIdentity(apiKey: string): string {
  return `api-key:${createHash("sha256").update(apiKey, "utf8").digest("hex").slice(0, 16)}`;
}
