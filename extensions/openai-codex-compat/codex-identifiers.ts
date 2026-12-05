export const CODEX_PROVIDER = "openai-codex";
export const CODEX_API = "openai-codex-responses";
export const PLATFORM_PROVIDER = "openai";
export const PLATFORM_API = "openai-responses";

export const CODEX_TOOL_CALL_PROVIDERS: ReadonlySet<string> = new Set([
  PLATFORM_PROVIDER,
  CODEX_PROVIDER,
  "opencode",
]);
