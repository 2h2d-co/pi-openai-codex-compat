import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { isObject, parseJsonRecord } from "../extensions/openai-codex-compat/codex-protocol.ts";
import {
  requireResponsesInputItems,
  type JsonRecord,
} from "../extensions/openai-codex-compat/codex-protocol.ts";
import type { CodexToolExecutionContext } from "../extensions/openai-codex-compat/tool-definition-contract.ts";
import { convertResponsesMessages } from "../extensions/openai-codex-compat/vendor/pi-ai/openai-responses-serialization.ts";
import registerVideoView, {
  type VideoViewTool,
} from "../extensions/openai-codex-compat/video-view.ts";
import {
  hostedVideoClient,
  type HostedContent,
  type HostedVideoClient,
} from "../extensions/openai-codex-compat/video-view-client.ts";
import {
  videoViewToolOutput,
  type VideoViewDetails,
} from "../extensions/openai-codex-compat/video-view-output.ts";
import {
  renderVideoViewCall,
  renderVideoViewResult,
} from "../extensions/openai-codex-compat/video-view-render.ts";
import { routeRegistry } from "./support/route-registry.ts";
import { testTheme } from "./support/test-theme.ts";

const SOURCE_REF = "sediment://file_test";
const METADATA = {
  duration_seconds: 8,
  window_seconds: [0, 2],
  frame_count: 2,
  audio_status: "present",
  next_cursor: null,
};
const PAGE: HostedContent[] = [
  { type: "text", text: JSON.stringify(METADATA) },
  { type: "text", text: "Frame at 0 seconds." },
  { type: "image", data: "AAAA", mimeType: "image/png" },
  { type: "text", text: "Frame at 1 seconds." },
  { type: "image", data: "BBBB", mimeType: "image/png" },
  { type: "text", text: "Audio [0.000s, 2.000s]" },
  { type: "audio", data: "CCCC", mimeType: "audio/wav" },
];

function codexModel(id: string, provider = "openai-codex"): Model<Api> {
  return {
    id,
    name: id,
    api: provider === "openai" ? "openai-responses" : "openai-codex-responses",
    provider,
    baseUrl: "https://chatgpt.com/backend-api",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
    contextWindow: 100_000,
    maxTokens: 10_000,
  } satisfies Model<Api>;
}

function toolContext(model: Model<Api>): CodexToolExecutionContext {
  return {
    cwd: "/work",
    isProjectTrusted: () => true,
    model,
    sessionManager: { getSessionId: () => "session-1", getBranch: () => [] },
    modelRegistry: {
      ...routeRegistry(),
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "token" }),
    },
  };
}

function videoTool(client: Partial<HostedVideoClient> = {}): {
  tool: VideoViewTool;
  uploads: string[];
  views: JsonRecord[];
} {
  let tool: VideoViewTool | undefined;
  const uploads: string[] = [];
  const views: JsonRecord[] = [];
  registerVideoView(
    {
      registerTool(definition) {
        tool = definition;
      },
      getAllTools: () => [],
    },
    undefined,
    () => ({
      async upload(path) {
        uploads.push(path);
        return SOURCE_REF;
      },
      async view(args) {
        views.push(args);
        return PAGE;
      },
      ...client,
    }),
  );
  assert.ok(tool);
  return { tool, uploads, views };
}

function run(
  tool: VideoViewTool,
  params: Parameters<VideoViewTool["execute"]>[1],
  modelId: string,
) {
  return tool.execute("call-1", params, undefined, undefined, toolContext(codexModel(modelId)));
}

function toolOutput(content: Message[], modelId: string): unknown {
  const items = requireResponsesInputItems(
    convertResponsesMessages(
      codexModel(modelId),
      { messages: content },
      new Set(["openai-codex"]),
      { includeSystemPrompt: false, toolResultOutput: videoViewToolOutput },
    ),
  );
  return items.find((item) => item.type === "function_call_output")?.["output"];
}

test("uploads a local video once and returns frames, with the audio in the details", async () => {
  const { tool, uploads, views } = videoTool();
  assert.equal(tool.exposure, "model-only");
  const result = await run(tool, { path: "@clips/a.mp4", fps: 2, end: 2 }, "gpt-6.3-astra");
  assert.deepEqual(uploads, ["/work/clips/a.mp4"]);
  assert.deepEqual(views, [
    { source_ref: SOURCE_REF, fps: 2, end: 2, modalities: ["frames", "audio"] },
  ]);
  assert.deepEqual(result.content, [
    { type: "text", text: JSON.stringify({ source_ref: SOURCE_REF, ...METADATA }) },
    { type: "text", text: "Frame at 0 seconds." },
    { type: "image", data: "AAAA", mimeType: "image/png" },
    { type: "text", text: "Frame at 1 seconds." },
    { type: "image", data: "BBBB", mimeType: "image/png" },
  ]);
  assert.deepEqual(result.details, {
    sourceRef: SOURCE_REF,
    path: "/work/clips/a.mp4",
    frameCount: 2,
    durationSeconds: 8,
    windowSeconds: [0, 2],
    hasNextPage: false,
    audio: [{ label: "Audio [0.000s, 2.000s]", data: "CCCC", mimeType: "audio/wav" }],
  });

  await run(tool, { source_ref: SOURCE_REF, cursor: "next", modalities: [] }, "gpt-6.3-astra");
  assert.equal(uploads.length, 1);
  assert.deepEqual(views[1], { source_ref: SOURCE_REF, cursor: "next", modalities: [] });
});

test("never requests audio for a model without audio input", async () => {
  const { tool, views } = videoTool();
  await run(tool, { source_ref: SOURCE_REF }, "gpt-6.2-sol");
  const both = await run(
    tool,
    { source_ref: SOURCE_REF, modalities: ["frames", "audio"] },
    "gpt-6.2-sol",
  );
  assert.deepEqual(
    views.map((view) => view["modalities"]),
    [["frames"], ["frames"]],
  );
  const [first] = both.content;
  assert.match(first?.type === "text" ? first.text : "", /does not accept audio input/);
  await assert.rejects(
    run(tool, { source_ref: SOURCE_REF, modalities: ["audio"] }, "gpt-6.2-sol"),
    /does not accept audio input/,
  );
});

test("rejects ambiguous sources, other routes, and results without metadata", async () => {
  const { tool, uploads, views } = videoTool();
  await assert.rejects(run(tool, {}, "gpt-6.3-astra"), /either path or source_ref/);
  await assert.rejects(
    run(tool, { path: "a.mp4", source_ref: SOURCE_REF }, "gpt-6.3-astra"),
    /either path or source_ref/,
  );
  await assert.rejects(
    tool.execute(
      "call-1",
      { source_ref: SOURCE_REF },
      undefined,
      undefined,
      toolContext(codexModel("gpt-6.3-astra", "openai")),
    ),
    /only with an OpenAI Codex model/,
  );
  assert.deepEqual([uploads, views], [[], []]);
  await assert.rejects(
    run(videoTool({ view: async () => [] }).tool, { source_ref: SOURCE_REF }, "gpt-6.3-astra"),
    /without metadata/,
  );
});

test("sends stored audio only to models that accept it", async () => {
  const { tool } = videoTool();
  const result = await run(tool, { source_ref: SOURCE_REF }, "gpt-6.3-astra");
  const history = (details: VideoViewDetails): Message[] => [
    { role: "user", content: "Watch it.", timestamp: 1 },
    {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "video_view",
      content: result.content,
      details: structuredClone(details),
      isError: false,
      timestamp: 2,
    },
  ];
  const frames = [
    { type: "input_text", text: JSON.stringify({ source_ref: SOURCE_REF, ...METADATA }) },
    { type: "input_text", text: "Frame at 0 seconds." },
    { type: "input_image", detail: "auto", image_url: "data:image/png;base64,AAAA" },
    { type: "input_text", text: "Frame at 1 seconds." },
    { type: "input_image", detail: "auto", image_url: "data:image/png;base64,BBBB" },
  ];
  assert.deepEqual(toolOutput(history(result.details), "gpt-6.3-astra"), [
    ...frames,
    { type: "input_text", text: "Audio [0.000s, 2.000s]" },
    { type: "input_audio", audio_url: "data:audio/wav;base64,CCCC" },
  ]);
  const withoutAudio = toolOutput(history(result.details), "gpt-6.2-sol");
  assert.ok(Array.isArray(withoutAudio));
  assert.deepEqual(withoutAudio.slice(0, -1), frames);
  assert.match(JSON.stringify(withoutAudio.at(-1)), /omitted because the current model/);
  assert.doesNotMatch(JSON.stringify(withoutAudio), /input_audio/);
});

type HostedRequest = { url: string; method: string; headers: Headers; body: unknown };

function hostedFetch(respond: (request: HostedRequest) => Response | undefined): {
  requests: HostedRequest[];
  fetch: typeof fetch;
} {
  const requests: HostedRequest[] = [];
  return {
    requests,
    async fetch(input, init) {
      const body = init?.body;
      const request = {
        url: input instanceof Request ? input.url : input.toString(),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: body instanceof Blob ? await body.text() : body,
      };
      requests.push(request);
      const response = respond(request);
      assert.ok(response, `unexpected request to ${request.url}`);
      return response;
    },
  };
}

function accountToken(): string {
  const payload = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account" } }),
  ).toString("base64url");
  return `header.${payload}.signature`;
}

function rpc(result: JsonRecord): Response {
  return new Response(
    `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, ...result })}\n\n`,
  );
}

async function clip(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "video-view-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "clip.mp4");
  await writeFile(path, "video bytes");
  return path;
}

test("uploads like the Codex CLI and keeps the login away from the storage URL", async (t) => {
  const path = await clip(t);
  let finalizations = 0;
  const hosted = hostedFetch(({ url }) => {
    if (url === "https://chatgpt.com/backend-api/files") {
      return Response.json({
        file_id: "file_test",
        upload_url: "https://storage.example/blob?signature=secret",
        upload_headers: { "x-ms-version": "1" },
      });
    }
    if (url.startsWith("https://storage.example/")) return new Response(null, { status: 201 });
    if (url === "https://chatgpt.com/backend-api/files/file_test/uploaded") {
      finalizations += 1;
      return Response.json(
        finalizations === 1
          ? { status: "retry" }
          : { status: "success", download_url: "https://storage.example/download" },
      );
    }
    if (url === "https://chatgpt.com/backend-api/ps/mcp") {
      return rpc({ result: { content: [], structuredContent: { source_ref: SOURCE_REF } } });
    }
    return undefined;
  });
  const client = hostedVideoClient({
    model: codexModel("gpt-6.3-astra"),
    authentication: { apiKey: accountToken() },
    fetch: hosted.fetch,
  });
  assert.equal(await client.upload(path), SOURCE_REF);

  const [created, stored] = hosted.requests;
  assert.deepEqual(JSON.parse(String(created?.body)), {
    file_name: "clip.mp4",
    file_size: 11,
    use_case: "codex",
  });
  assert.equal(created?.headers.get("chatgpt-account-id"), "account");
  assert.equal(stored?.method, "PUT");
  assert.equal(stored?.body, "video bytes");
  assert.equal(stored?.headers.get("x-ms-blob-type"), "BlockBlob");
  assert.equal(stored?.headers.get("x-ms-version"), "1");
  assert.equal(stored?.headers.get("authorization"), null);
  assert.equal(stored?.headers.get("chatgpt-account-id"), null);
  const call = parseJsonRecord(String(hosted.requests.at(-1)?.body));
  assert.deepEqual(call["params"], {
    name: "video_understanding.get_metadata",
    arguments: {
      path: { file_id: "file_test", download_url: "https://storage.example/download" },
    },
  });
});

test("reports hosted failures without the signed storage URL", async (t) => {
  const path = await clip(t);
  const failing = hostedFetch(({ url }) =>
    url.startsWith("https://storage.example/")
      ? new Response("denied", { status: 403 })
      : Response.json({
          file_id: "file_test",
          upload_url: "https://storage.example/blob?signature=secret",
        }),
  );
  const options = {
    model: codexModel("gpt-6.3-astra"),
    authentication: { apiKey: accountToken() },
  };
  await assert.rejects(
    hostedVideoClient({ ...options, fetch: failing.fetch }).upload(path),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Uploading the video failed with HTTP 403.");
      return true;
    },
  );

  const failures: Array<[JsonRecord, RegExp]> = [
    [
      { result: { isError: true, content: [{ type: "text", text: "bad reference" }] } },
      /failed: bad reference/,
    ],
    [{ error: { code: -32602, message: "Unknown tool" } }, /rejected video_view: Unknown tool/],
  ];
  for (const [response, expected] of failures) {
    const client = hostedVideoClient({
      ...options,
      fetch: hostedFetch(() => rpc(response)).fetch,
    });
    await assert.rejects(client.view({ source_ref: SOURCE_REF }), expected);
  }
  const empty = hostedVideoClient({ ...options, fetch: hostedFetch(() => new Response("")).fetch });
  await assert.rejects(empty.view({ source_ref: SOURCE_REF }), /returned no result/);
});

test("waits out the service's rate limit, up to a minute", async () => {
  const limited = (seconds: number) =>
    rpc({
      result: {
        isError: true,
        content: [{ type: "text", text: "Video Tool rate limit exceeded." }],
        structuredContent: { error_code: "RATE_LIMITED", retry_after_seconds: seconds },
      },
    });
  const waits: number[] = [];
  const client = (respond: () => Response) =>
    hostedVideoClient({
      model: codexModel("gpt-6.3-astra"),
      authentication: { apiKey: accountToken() },
      fetch: hostedFetch(respond).fetch,
      wait: async (ms) => {
        waits.push(ms);
      },
    });
  const responses = [limited(7), limited(2), rpc({ result: { content: [...PAGE] } })];
  assert.deepEqual(
    await client(() => responses.shift() ?? limited(1)).view({ source_ref: SOURCE_REF }),
    PAGE,
  );
  assert.deepEqual(waits.splice(0), [7000, 2000]);

  await assert.rejects(
    client(() => limited(25)).view({ source_ref: SOURCE_REF }),
    /rate limit exceeded/,
  );
  assert.deepEqual(waits, [25_000, 25_000]);
});

test("reads the media of a hosted result", async () => {
  const client = hostedVideoClient({
    model: codexModel("gpt-6.3-astra"),
    authentication: { apiKey: accountToken() },
    fetch: hostedFetch(() => rpc({ result: { content: PAGE.map((item) => ({ ...item })) } })).fetch,
  });
  assert.deepEqual(await client.view({ source_ref: SOURCE_REF }), PAGE);
});

test("summarizes a video call and its result", async () => {
  const { tool } = videoTool();
  const result = await run(tool, { path: "a.mp4" }, "gpt-6.3-astra");
  assert.ok(isObject(result.details));
  const theme = testTheme();
  const context = { outputPad: 1, isPartial: false, isError: false };
  const plain = (lines: readonly string[]) =>
    lines.join("\n").replace(new RegExp(String.raw`\u001b\[[0-?]*[ -/]*[@-~]`, "gu"), "");
  assert.match(
    plain(
      renderVideoViewCall(
        { path: "a.mp4", start: 1, end: 2.5, fps: 10, modalities: ["frames", "audio"] },
        theme,
        context,
      ).render(120),
    ),
    /video_view {2}a\.mp4 · 1s–2\.5s · 10 fps · frames \+ audio/,
  );
  const collapsed = plain(
    renderVideoViewResult(result, { expanded: false, isPartial: false }, theme, context).render(
      120,
    ),
  );
  assert.match(collapsed, /Viewed video {2}2 frames · audio · 0s–2s of 8s/);
  assert.doesNotMatch(collapsed, /source_ref/);
  assert.match(
    plain(
      renderVideoViewResult(
        { content: [{ type: "text", text: "no such file" }] },
        { expanded: false, isPartial: false },
        theme,
        { ...context, isError: true },
      ).render(120),
    ),
    /video_view failed\s+no such file/,
  );
});
