import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type SessionSetupGateApi = Pick<ExtensionAPI, "on">;

export type SessionSetupGate = {
  /** Open the gate when the session starts. Register it after every other `session_start` handler. */
  openOnSessionStart: () => void;
};

/**
 * Holds agent runs and compaction until this extension has set up the session.
 *
 * Pi accepts a prompt while it still runs `session_start` handlers, one extension after another.
 * Until this extension's handlers have run, Pi's own `openai-codex` provider builds requests, the
 * active tools ignore the settings, and the configuration ignores settings applied to the session.
 * Pi's provider declares `web.run` and `image_gen.imagegen` as plain functions, and Codex refuses
 * the request because tool names must not contain a dot.
 *
 * Pi awaits `before_agent_start` handlers before it applies a run's tools and sends its first
 * request, and `session_before_compact` handlers before it compacts. Both wait here until the
 * session starts. Register this gate before the compaction handlers, so that they run after the
 * wait. Each session loads the extension again, so each session gets its own gate.
 */
export default function createSessionSetupGate(pi: SessionSetupGateApi): SessionSetupGate {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  pi.on("before_agent_start", async () => {
    await opened;
  });
  pi.on("session_before_compact", async () => {
    await opened;
  });
  return {
    openOnSessionStart: () => {
      pi.on("session_start", () => {
        open();
      });
    },
  };
}
