import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CODEX_PROVIDER, PLATFORM_PROVIDER } from "./codex-identifiers.ts";
import { resolveCodexInstallationId } from "./codex-installation.ts";
import type { CodexServiceTierCatalog } from "./codex-model-catalog.ts";
import type { ConfigResolver } from "./codex-provider/codex-provider-contracts.ts";
import {
  CodexProviderRuntime,
  type CodexProviderRuntimeApi,
} from "./codex-provider/codex-provider-runtime.ts";

export type { CodexResponseRetryPolicy } from "./codex-provider/codex-provider-contracts.ts";
export { CodexProviderRuntime } from "./codex-provider/codex-provider-runtime.ts";

export type CodexProviderApi = CodexProviderRuntimeApi &
  Pick<ExtensionAPI, "on" | "registerProvider">;

export function registerCodexProvider(
  pi: CodexProviderApi,
  resolveConfig: ConfigResolver,
  catalog: CodexServiceTierCatalog,
): CodexProviderRuntime {
  const runtime = new CodexProviderRuntime(
    pi,
    resolveConfig,
    catalog,
    resolveCodexInstallationId(),
  );
  pi.on("session_start", (_event, ctx) => {
    const base =
      ctx.modelRegistry.getRegisteredNativeProvider(CODEX_PROVIDER) ??
      ctx.modelRegistry.getProvider(CODEX_PROVIDER);
    if (!base) throw new Error("Pi's built-in OpenAI Codex provider is unavailable.");
    pi.registerProvider(runtime.createProvider(base));
    // The same models on the OpenAI API, with an API key. Pi's adapter keeps the rest.
    const platformBase =
      ctx.modelRegistry.getRegisteredNativeProvider(PLATFORM_PROVIDER) ??
      ctx.modelRegistry.getProvider(PLATFORM_PROVIDER);
    if (!platformBase) throw new Error("Pi's built-in OpenAI provider is unavailable.");
    pi.registerProvider(runtime.createPlatformProvider(platformBase, ctx.modelRegistry));
  });
  pi.on("agent_start", (_event, ctx) => runtime.beginAgentTurn(ctx));
  pi.on("agent_end", (_event, ctx) => runtime.endAgentTurn(ctx));
  return runtime;
}
