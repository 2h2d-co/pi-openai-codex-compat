import { setTimeout as delay } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  isObject,
  requireJsonRecord,
  type JsonRecord,
} from "../../extensions/openai-codex-compat/codex-protocol.ts";

// Codex refuses a request whose tool names break this pattern.
const CODEX_TOOL_NAME = /^[a-zA-Z0-9_-]+$/;

function sse(events: readonly JsonRecord[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

/** A Codex backend that refuses invalid tool names, as Codex does, and otherwise replies "ok". */
function installCodexBackend(): void {
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    value: function () {
      throw new Error("The startup fixture must not open a WebSocket");
    },
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/codex/models")) return Response.json({ models: [] });
    const body = init?.body;
    const text =
      typeof body === "string"
        ? body
        : body instanceof Uint8Array
          ? zstdDecompressSync(body).toString()
          : "";
    const request = requireJsonRecord(JSON.parse(text));
    const items = Array.isArray(request["input"]) ? request["input"].filter(isObject) : [];
    const tools = [
      ...(Array.isArray(request["tools"]) ? request["tools"].filter(isObject) : []),
      ...items.flatMap((item) =>
        item["type"] === "additional_tools" && Array.isArray(item["tools"])
          ? item["tools"].filter(isObject)
          : [],
      ),
    ];
    const invalid = tools.find(
      (tool) => typeof tool["name"] !== "string" || !CODEX_TOOL_NAME.test(tool["name"]),
    );
    if (invalid) {
      return Response.json(
        { error: { message: "Invalid tool name.", type: "invalid_request_error" } },
        { status: 400 },
      );
    }
    return sse([
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "message",
          id: "msg_ok",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "ok", annotations: [] }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_ok",
          status: "completed",
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
        },
      },
    ]);
  };
}

/**
 * Loaded before the package under test. Its `session_start` handler sends a user message and then
 * stays busy, as a slow extension would, so the message's run starts before the package has set
 * up the session.
 */
export default function (pi: ExtensionAPI): void {
  if (process.env["PI_CODEX_CLI_MOCK"] === "1") installCodexBackend();
  pi.on("session_start", async () => {
    pi.sendUserMessage("Reply with the single word ok.");
    await delay(1_000);
  });
}
