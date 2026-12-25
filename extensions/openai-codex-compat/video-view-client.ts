import { openAsBlob } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isObject, type JsonRecord } from "./codex-protocol.ts";
import { codexHttpError } from "./codex-transport/codex-transport-errors.ts";
import {
  jsonHeaders,
  requestAccountId,
  resolveChatGptApiUrl,
} from "./codex-transport/codex-transport-request-headers.ts";
import { sleep } from "./codex-transport/codex-transport-retry.ts";
import type { CodexToolAuthentication } from "./tool-runtime.ts";
import { isNumber, isString } from "./value-contracts.ts";

/** The upload limit of the Codex CLI. */
export const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 2 * 60_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
const FINALIZE_TIMEOUT_MS = 30_000;
const FINALIZE_RETRY_MS = 250;
/** The service limits calls in quick succession and names the wait, 2 to 14 seconds in tests. */
const RATE_LIMIT_TIMEOUT_MS = 60_000;

/** A content block of a hosted tool result. */
export type HostedContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string };

export type HostedVideoClient = {
  /** Upload a local video and return its `source_ref`. */
  upload: (path: string) => Promise<string>;
  view: (args: JsonRecord) => Promise<HostedContent[]>;
};

export type HostedVideoClientOptions = {
  model: Model<Api>;
  authentication: CodexToolAuthentication;
  signal?: AbortSignal | undefined;
  fetch?: typeof fetch;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

function hostedContent(value: unknown): HostedContent[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).flatMap((item): HostedContent[] => {
    if (item.type === "text" && isString(item.text)) return [{ type: "text", text: item.text }];
    if (
      (item.type === "image" || item.type === "audio") &&
      isString(item["data"]) &&
      isString(item["mimeType"])
    ) {
      return [{ type: item.type, data: item["data"], mimeType: item["mimeType"] }];
    }
    return [];
  });
}

/** The wait a rate-limited result asks for, or `undefined` for every other result. */
function rateLimitDelayMs(result: JsonRecord): number | undefined {
  const error = result["structuredContent"];
  if (!isObject(error) || error["error_code"] !== "RATE_LIMITED") return undefined;
  const seconds = error["retry_after_seconds"];
  return isNumber(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/** Read the JSON-RPC response of a JSON or server-sent-event body. */
function rpcResponse(body: string): JsonRecord {
  const messages = body.trimStart().startsWith("{")
    ? [body]
    : body.split(/\r?\n\r?\n/u).map((event) =>
        event
          .split(/\r?\n/u)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length))
          .join("\n"),
      );
  for (const message of messages) {
    if (message.trim().length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(message);
    } catch (error) {
      throw new Error("OpenAI's video service returned an invalid response.", { cause: error });
    }
    if (isObject(value) && ("result" in value || "error" in value)) return value;
  }
  throw new Error("OpenAI's video service returned no result.");
}

/**
 * OpenAI's hosted video tools, which the Codex CLI reaches through its Video Understanding plugin.
 * The CLI uploads a local video as a Codex file, asks `get_metadata` for the reference, and reads
 * frames and audio with `video_view`. The MCP server needs no session: it answers a single
 * `tools/call` request.
 */
export function hostedVideoClient(options: HostedVideoClientOptions): HostedVideoClient {
  const { model, authentication } = options;
  const send = options.fetch ?? globalThis.fetch;
  const wait = options.wait ?? sleep;
  const accountId = requestAccountId(model, authentication.apiKey);

  const limited = (timeoutMs: number): AbortSignal => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  };

  const post = async (path: string, body: JsonRecord): Promise<string> => {
    const headers = jsonHeaders(
      model.headers,
      authentication.headers,
      undefined,
      accountId,
      authentication.apiKey,
    );
    headers.set("accept", "application/json, text/event-stream");
    const response = await send(resolveChatGptApiUrl(model.baseUrl, path), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: limited(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) throw codexHttpError(response.status, response.statusText, text);
    return text;
  };

  const postFile = async (path: string, body: JsonRecord): Promise<JsonRecord> => {
    const value: unknown = JSON.parse(await post(path, body));
    if (!isObject(value)) throw new Error("OpenAI returned an invalid file-upload response.");
    return value;
  };

  const requestTool = async (name: string, args: JsonRecord): Promise<JsonRecord> => {
    const response = rpcResponse(
      await post("ps/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: `video_understanding.${name}`, arguments: args },
      }),
    );
    const error = response["error"];
    if (isObject(error)) {
      throw new Error(
        `OpenAI's video service rejected ${name}: ${isString(error["message"]) ? error["message"] : "unknown error"}`,
      );
    }
    const result = response["result"];
    if (!isObject(result)) throw new Error("OpenAI's video service returned an invalid result.");
    return result;
  };

  const callTool = async (name: string, args: JsonRecord): Promise<JsonRecord> => {
    let result = await requestTool(name, args);
    let waited = 0;
    for (;;) {
      const delay = result["isError"] === true ? rateLimitDelayMs(result) : undefined;
      if (delay === undefined || waited + delay > RATE_LIMIT_TIMEOUT_MS) break;
      await wait(delay, options.signal);
      waited += delay;
      result = await requestTool(name, args);
    }
    if (result["isError"] === true) {
      const message = hostedContent(result["content"])
        .flatMap((item) => (item.type === "text" ? [item.text] : []))
        .join("\n");
      throw new Error(`OpenAI's video service failed: ${message || "unknown error"}`);
    }
    return result;
  };

  const uploadFile = async (path: string): Promise<{ fileId: string; downloadUrl: string }> => {
    const file = await stat(path);
    if (!file.isFile()) throw new Error(`Not a file: ${path}`);
    if (file.size > MAX_VIDEO_BYTES) {
      throw new Error(`The video is larger than the 512 MiB upload limit: ${path}`);
    }
    const created = await postFile("files", {
      file_name: basename(path),
      file_size: file.size,
      use_case: "codex",
    });
    const fileId = created["file_id"];
    const uploadUrl = created["upload_url"];
    if (!isString(fileId) || !isString(uploadUrl)) {
      throw new Error("OpenAI returned an invalid file-upload response.");
    }
    const headers = new Headers({ "x-ms-blob-type": "BlockBlob" });
    if (isObject(created["upload_headers"])) {
      for (const [name, value] of Object.entries(created["upload_headers"])) {
        if (isString(value)) headers.set(name, value);
      }
    }
    // The storage URL carries its own authorization, so it gets no OpenAI credentials and never
    // appears in an error.
    const stored = await send(uploadUrl, {
      method: "PUT",
      headers,
      body: await openAsBlob(path),
      signal: limited(UPLOAD_TIMEOUT_MS),
    });
    await stored.body?.cancel();
    if (!stored.ok) throw new Error(`Uploading the video failed with HTTP ${stored.status}.`);

    const deadline = Date.now() + FINALIZE_TIMEOUT_MS;
    for (;;) {
      const finalized = await postFile(`files/${encodeURIComponent(fileId)}/uploaded`, {});
      if (finalized["status"] === "success" && isString(finalized["download_url"])) {
        return { fileId, downloadUrl: finalized["download_url"] };
      }
      if (finalized["status"] !== "retry" || Date.now() >= deadline) {
        throw new Error("OpenAI did not accept the uploaded video.");
      }
      await wait(FINALIZE_RETRY_MS, options.signal);
    }
  };

  return {
    async upload(path) {
      const { fileId, downloadUrl } = await uploadFile(path);
      const result = await callTool("get_metadata", {
        path: { file_id: fileId, download_url: downloadUrl },
      });
      const metadata = result["structuredContent"];
      if (!isObject(metadata) || !isString(metadata["source_ref"])) {
        throw new Error("OpenAI's video service returned no source_ref.");
      }
      return metadata["source_ref"];
    },
    async view(args) {
      return hostedContent((await callTool("video_view", args))["content"]);
    },
  };
}
