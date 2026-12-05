import { isString } from "../value-contracts.ts";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isObject, type JsonRecord } from "../codex-protocol.ts";
import { normalizeReplayItem } from "../responses-replay.ts";
import type {
  CachedRequestDecision,
  CodexTransportOptions,
  CodexWebSocketAttempt,
  WebSocketLike,
} from "./codex-transport-contracts.ts";
import { transportDiagnostic } from "./codex-transport-diagnostics.ts";
import {
  CodexProtocolError,
  extractWebSocketCloseError,
  extractWebSocketError,
  thrownMessage,
} from "./codex-transport-errors.ts";
import { decodeWebSocketData, isTerminalEvent, normalizeEvent } from "./codex-transport-events.ts";
import { requestRoute } from "../compat-route.ts";
import {
  CODEX_WS_REQUEST_START_METADATA_KEY,
  captureModelsEtagEvent,
  captureTurnStateEvent,
  resolveResponsesWebSocketUrl,
  serializedBytes,
  withTurnStateMetadata,
} from "./codex-transport-request-headers.ts";
import {
  acquireWebSocket,
  closeSocket,
  getOrCreateWebSocketDebugStats,
  websocketSessions,
} from "./codex-transport-websocket-pool.ts";
import {
  cachedRequestBody,
  jsonWireRequestBody,
  requestInputLength,
} from "./codex-transport-websocket-continuation.ts";

export async function* parseWebSocket(
  socket: WebSocketLike,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AsyncGenerator<JsonRecord> {
  const queue: JsonRecord[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  let failure: Error | undefined;
  let terminal = false;

  const notify = () => {
    const current = wake;
    wake = undefined;
    current?.();
  };
  const onMessage = (event: unknown) => {
    let text: string | undefined;
    const messageTask = (async () => {
      if (!isObject(event)) return;
      text = await decodeWebSocketData(event["data"]);
      if (!text) return;
      const parsed: unknown = JSON.parse(text);
      if (!isObject(parsed)) throw new Error("Invalid WebSocket event");
      const type = parsed.type;
      if (
        type === "response.completed" ||
        type === "response.done" ||
        type === "response.incomplete" ||
        type === "response.failed"
      ) {
        terminal = true;
        done = true;
      }
      queue.push(parsed);
      notify();
    })();
    messageTask.catch((error: unknown) => {
      failure = new CodexProtocolError(
        `Invalid Codex WebSocket JSON: ${thrownMessage(error)}`,
        text,
        error,
      );
      done = true;
      notify();
    });
  };
  const onError = (event: unknown) => {
    if (!failure) failure = extractWebSocketError(event);
    done = true;
    notify();
  };
  const onClose = (event: unknown) => {
    if (!terminal && !failure) failure = extractWebSocketCloseError(event);
    done = true;
    notify();
  };
  const onAbort = () => {
    failure = new Error("Request was aborted");
    done = true;
    notify();
  };

  socket.addEventListener("message", onMessage);
  socket.addEventListener("error", onError);
  socket.addEventListener("close", onClose);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) throw new Error("Request was aborted");
      if (queue.length > 0) {
        const event = queue.shift();
        if (event === undefined) {
          throw new Error("The queued WebSocket event is missing.");
        }
        yield event;
        continue;
      }
      if (done) break;
      await new Promise<void>((resolve, reject) => {
        wake = resolve;
        if (timeoutMs !== undefined && timeoutMs > 0) {
          const timer = setTimeout(() => {
            const error = new Error(`WebSocket idle timeout after ${timeoutMs}ms`);
            failure = error;
            done = true;
            wake = undefined;
            closeSocket(socket, "idle_timeout");
            reject(error);
          }, timeoutMs);
          const priorWake = wake;
          wake = () => {
            clearTimeout(timer);
            priorWake();
          };
        }
      });
    }
    if (failure) throw failure;
    if (!terminal) throw new Error("WebSocket stream closed before response.completed");
  } finally {
    socket.removeEventListener("message", onMessage);
    socket.removeEventListener("error", onError);
    socket.removeEventListener("close", onClose);
    signal?.removeEventListener("abort", onAbort);
  }
}

const HOSTED_TOOL_TYPES: ReadonlySet<string> = new Set([
  "web_search",
  "web_search_preview",
  "image_generation",
]);

/** The hosted tool types a request declares. */
export function hostedToolTypes(body: JsonRecord): Set<string> {
  const types = new Set<string>();
  for (const tool of Array.isArray(body.tools) ? body.tools : []) {
    if (isObject(tool) && isString(tool.type) && HOSTED_TOOL_TYPES.has(tool.type)) {
      types.add(tool.type);
    }
  }
  return types;
}

export async function* requestWebSocket(
  model: Model<Api>,
  body: JsonRecord,
  options: CodexTransportOptions,
  headers: Headers,
  sessionId: string | undefined,
  accountId: string,
  timeoutMs: number | undefined,
  connectTimeoutMs: number,
  requestBytes: number,
  onAttempt: (attempt: CodexWebSocketAttempt) => void,
): AsyncGenerator<JsonRecord> {
  const route = requestRoute(model);
  // An OpenAI API connection that answered a client tool call without a hosted tool rejects
  // every later request that declares it ("The 'web_search' tool is not available for this
  // request"), even one that resends the whole history. A new connection accepts it.
  const hostedTools = route === "platform" ? hostedToolTypes(body) : undefined;
  const acquired = await acquireWebSocket(
    resolveResponsesWebSocketUrl(model),
    headers,
    sessionId,
    accountId,
    options.signal,
    connectTimeoutMs,
    hostedTools
      ? (entry) => [...hostedTools].every((type) => entry.hostedToolTypes?.has(type) === true)
      : undefined,
  );
  if (hostedTools && acquired.entry) {
    acquired.entry.hostedToolTypes = new Set([
      ...(acquired.entry.hostedToolTypes ?? []),
      ...hostedTools,
    ]);
  }
  let keep = false;
  let responseHandleActive = true;
  const discard = (): boolean => {
    if (!responseHandleActive) return false;
    responseHandleActive = false;
    if (acquired.entry) delete acquired.entry.continuation;
    acquired.release(false);
    return true;
  };
  try {
    if (options.signal?.aborted) throw new Error("Request was aborted");
    const useContinuation =
      options.transport === "auto" || options.transport === "websocket-cached";
    const routed = withTurnStateMetadata(body, options.turnState);
    const fullBody =
      useContinuation && acquired.entry ? jsonWireRequestBody(routed.body) : routed.body;
    const decision =
      useContinuation && acquired.entry
        ? cachedRequestBody(acquired.entry, fullBody)
        : ({ body: fullBody, contextMode: "full" } satisfies CachedRequestDecision);
    const requestBody = decision.body;
    const warmup = options.warmup === true;
    const requestStartedAtUnixMs = String(Date.now());
    const responseCreateBody = (candidate: JsonRecord): JsonRecord => {
      const responseBody: JsonRecord = { type: "response.create", ...candidate };
      if (route === "codex") {
        const clientMetadata = isObject(candidate.client_metadata)
          ? { ...candidate.client_metadata }
          : {};
        clientMetadata[CODEX_WS_REQUEST_START_METADATA_KEY] = requestStartedAtUnixMs;
        responseBody.client_metadata = clientMetadata;
      }
      if (warmup) responseBody["generate"] = false;
      return responseBody;
    };
    const fullRequestJson = JSON.stringify(responseCreateBody(fullBody));
    const wireRequestJson = JSON.stringify(responseCreateBody(requestBody));
    const attempt: CodexWebSocketAttempt = {
      connection: acquired.reused ? "reused" : "new",
      contextMode: decision.contextMode,
      inputItems: requestInputLength(requestBody),
      fullInputItems: requestInputLength(fullBody),
      fullRequestBytes: serializedBytes(fullRequestJson),
      wireRequestBytes: serializedBytes(wireRequestJson),
    };
    if (decision.previousResponseId) attempt.previousResponseId = decision.previousResponseId;
    if (decision.bypassReason) attempt.bypassReason = decision.bypassReason;
    if (decision.historyMismatch) attempt.historyMismatch = decision.historyMismatch;
    if (decision.cacheIdentityPreserved !== undefined) {
      attempt.cacheIdentityPreserved = decision.cacheIdentityPreserved;
    }
    if (options.turnState) {
      attempt.turnStateReplayed = routed.replayedValue !== undefined;
      if (routed.replayedValue) attempt.turnStateReplayedValue = routed.replayedValue;
    }
    onAttempt(attempt);
    const stats = sessionId ? getOrCreateWebSocketDebugStats(sessionId) : undefined;
    if (stats) {
      stats.requests += 1;
      if (warmup) stats.prewarmRequests += 1;
      if (acquired.reused) stats.connectionsReused += 1;
      else stats.connectionsCreated += 1;
      if (useContinuation) stats.cachedContextRequests += 1;
      if (requestBody.store === true) stats.storeTrueRequests += 1;
      stats.lastInputItems = requestInputLength(requestBody);
      if (isString(requestBody.previous_response_id)) {
        stats.deltaRequests += 1;
        stats.lastDeltaInputItems = requestInputLength(requestBody);
        stats.lastPreviousResponseId = requestBody.previous_response_id;
      } else {
        stats.fullContextRequests += 1;
        delete stats.lastDeltaInputItems;
        delete stats.lastPreviousResponseId;
      }
    }
    options.onWebSocketResponseHandle?.({
      discard,
      failParsing(error) {
        if (!discard()) return false;
        options.onTransportDiagnostic?.(
          transportDiagnostic(error, options.transport ?? "auto", true, requestBytes),
        );
        return true;
      },
    });
    acquired.socket.send(wireRequestJson);
    const responseItems: JsonRecord[] = [];
    let responseId: string | undefined;
    let responseCompleted = false;
    for await (const event of parseWebSocket(acquired.socket, options.signal, timeoutMs)) {
      await options.forwardRawEvent?.(event);
      captureTurnStateEvent(event, options.turnState);
      captureModelsEtagEvent(event, options.onModelsEtag);
      if (event.type === "response.metadata") continue;
      if (
        event.type === "response.created" &&
        isObject(event.response) &&
        isString(event.response.id)
      ) {
        responseId = event.response.id;
      }
      if (event.type === "response.output_item.done" && isObject(event.item)) {
        responseItems.push(structuredClone(event.item));
      }
      if (
        (event.type === "response.completed" ||
          event.type === "response.done" ||
          event.type === "response.incomplete" ||
          event.type === "response.failed") &&
        isObject(event.response)
      ) {
        if (event.type === "response.completed" || event.type === "response.done") {
          responseCompleted = true;
        }
        if (isString(event.response.id)) responseId = event.response.id;
      }
      const normalized = normalizeEvent(event);
      if (!normalized) continue;
      yield normalized;
      if (isTerminalEvent(normalized)) break;
    }
    if (options.signal?.aborted) throw new Error("Request was aborted");
    if (useContinuation && acquired.entry && responseId && responseCompleted) {
      const entry = acquired.entry;
      const continuation = {
        lastRequestBody: fullBody,
        lastResponseId: responseId,
        lastResponseItems: responseItems.map(normalizeReplayItem),
      };
      entry.continuation = continuation;
      if (sessionId) {
        options.onContinuationReady?.({
          responseId,
          replaceResponseItems(items) {
            if (
              websocketSessions.get(sessionId)?.get(accountId) !== entry ||
              entry.continuation !== continuation ||
              continuation.lastResponseId !== responseId
            ) {
              return false;
            }
            continuation.lastResponseItems = items.map((item) => structuredClone(item));
            return true;
          },
        });
      }
    }
    keep = true;
  } catch (error) {
    responseHandleActive = false;
    throw error;
  } finally {
    if (!keep && acquired.entry) delete acquired.entry.continuation;
    acquired.release(keep);
  }
}
