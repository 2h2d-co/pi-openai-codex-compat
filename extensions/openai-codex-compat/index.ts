import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as piAi from "@earendil-works/pi-ai";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import { requirePiRuntime } from "./pi-runtime.ts";
import { DEFAULT_CONFIG, loadConfig, type CodexCompatConfig } from "./config.ts";
import type { ConfigContext } from "./config-context.ts";
import { registerCodexProvider } from "./codex-provider.ts";
import { CodexModelCatalog, startSelectedModelCatalogLoad } from "./codex-model-catalog.ts";
import { installCodexFooter } from "./footer.ts";
import registerCodexModelPolicy, { codexModelPolicyApi } from "./model-policy.ts";
import registerOutputLimitContinuation, {
  outputLimitContinuationApi,
} from "./output-limit-continuation.ts";
import registerRemoteCompaction, { remoteCompactionApi } from "./remote-compaction.ts";
import registerCodexRequestOptions from "./request-options.ts";
import createSessionSetupGate from "./session-setup-gate.ts";
import registerCodexSettings, { loadSessionConfig } from "./settings-pane.ts";
import registerCodexThreadLineage, { codexThreadLineageApi } from "./codex-thread-lineage.ts";
import registerCodexTools, { syncCodexTools } from "./tools.ts";
import { routeServiceTiers } from "./service-tier.ts";

export {
  closeOpenAICodexWebSocketSessions,
  getOpenAICodexWebSocketDebugStats,
  resetOpenAICodexWebSocketDebugStats,
  type OpenAICodexWebSocketDebugStats,
} from "./codex-transport.ts";

export default function registerOpenAICodexCompat(pi: ExtensionAPI): void {
  requirePiRuntime(piAi, piCodingAgent, pi);
  // Registered first, so compaction handlers run after its wait.
  const setupGate = createSessionSetupGate(pi);
  const catalog = new CodexModelCatalog();
  let activeConfig: CodexCompatConfig | undefined;
  let sessionContext: Parameters<typeof loadSessionConfig>[0] | undefined;
  const resolveConfig = (ctx: ConfigContext): CodexCompatConfig => {
    activeConfig ??= sessionContext
      ? loadSessionConfig(sessionContext)
      : loadConfig(ctx.cwd, ctx.isProjectTrusted());
    return activeConfig;
  };
  const resolveToolBackground = () => activeConfig?.toolBackground ?? DEFAULT_CONFIG.toolBackground;
  const resolveApplyPatchDebug = () =>
    activeConfig?.applyPatchDebug ?? DEFAULT_CONFIG.applyPatchDebug;
  const resolveApplyPatchDiagnostics = () =>
    activeConfig?.applyPatchDiagnostics ?? DEFAULT_CONFIG.applyPatchDiagnostics;

  pi.on("session_start", (event, ctx) => {
    sessionContext = ctx;
    activeConfig = undefined;
    activeConfig = resolveConfig(ctx);
    installCodexFooter(ctx, resolveConfig, catalog);
    // Load the account's catalog now, so the footer and settings show the tier requests will use.
    startSelectedModelCatalogLoad(catalog, ctx);
    if (event.reason !== "reload" && ctx.mode === "tui") {
      ctx.ui.notify("pi-openai-codex-compat loaded · /codex-settings", "info");
    }
  });

  pi.on("model_select", (_event, ctx) => {
    startSelectedModelCatalogLoad(catalog, ctx);
  });

  const commandTools = registerCodexTools(
    pi,
    resolveConfig,
    resolveToolBackground,
    resolveApplyPatchDebug,
    resolveApplyPatchDiagnostics,
  );
  registerCodexThreadLineage(codexThreadLineageApi(pi));
  const codexProvider = registerCodexProvider(pi, resolveConfig, catalog);
  const modelPolicy = codexModelPolicyApi(pi);
  registerCodexRequestOptions(pi, resolveConfig);
  registerOutputLimitContinuation(outputLimitContinuationApi(pi));
  registerRemoteCompaction(remoteCompactionApi(pi), codexProvider, resolveConfig);
  registerCodexModelPolicy(modelPolicy, resolveConfig, commandTools);
  registerCodexSettings(pi, {
    getConfig: resolveConfig,
    serviceTiers: (model) =>
      routeServiceTiers(model, (modelId) => catalog.currentServiceTiers(modelId)),
    hasPersistentSessions: commandTools.hasPersistentSessions,
    onChange(config, ctx) {
      activeConfig = config;
      codexProvider.updateSessionConfig(ctx.sessionId, config);
      syncCodexTools(modelPolicy, ctx.route, config, commandTools);
    },
  });
  // Registered last, after every other session_start handler.
  setupGate.openOnSessionStart();
}
