import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { compatRoute } from "./compat-route.ts";
import { isObject, type JsonRecord } from "./codex-protocol.ts";
import type { CodexToolBackgroundResolver } from "./codex-tool-surface.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import type {
  CodexToolExecutionContext,
  ToolDefinitionWithContext,
} from "./tool-definition-contract.ts";
import { codexToolAuthentication } from "./tool-runtime.ts";
import { isNumber, isString } from "./value-contracts.ts";
import {
  hostedVideoClient,
  type HostedContent,
  type HostedVideoClient,
  type HostedVideoClientOptions,
} from "./video-view-client.ts";
import { acceptsAudioInput, type VideoViewDetails } from "./video-view-output.ts";
import { renderVideoViewCall, renderVideoViewResult } from "./video-view-render.ts";
import {
  VIDEO_VIEW_PARAMETERS,
  VIDEO_VIEW_TOOL_NAME,
  type VideoModality,
  type VideoViewParameters,
} from "./video-view-schema.ts";

export type VideoViewTool = ToolDefinitionWithContext<
  typeof VIDEO_VIEW_PARAMETERS,
  VideoViewDetails,
  Record<string, never>,
  CodexToolExecutionContext
>;
export type VideoViewApi = Pick<ExtensionAPI, "getAllTools"> & {
  registerTool: (tool: VideoViewTool) => void;
};

const VIDEO_VIEW_DESCRIPTION = `View timestamped frames of an MP4 or WebM video, and hear its audio when the model accepts audio input. OpenAI decodes the video, so a local file is uploaded to OpenAI.

- Pass \`path\` for a local file the first time. Reuse the returned \`source_ref\` for every later window, page, and follow-up.
- For an overview, sample sparsely across the whole video, about 8 to 12 frames. Then inspect shorter windows around the relevant moments.
- Raise \`fps\` over a short window for fast motion. Raise \`resolution\` for a single frame with small text.
- A page holds at most 12 frames. When the result has a \`next_cursor\`, pass it as \`cursor\` with the same arguments to continue, for example when the audio is still pending.
- Base conclusions on the returned frames and audio, and cite timestamps.`;

/** Split the metadata the server returns as JSON in the first text block from the media. */
function parseMetadata(content: readonly HostedContent[]): {
  metadata: JsonRecord;
  media: readonly HostedContent[];
} {
  const [first, ...media] = content;
  if (first?.type === "text") {
    try {
      const metadata: unknown = JSON.parse(first.text);
      if (isObject(metadata)) return { metadata, media };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw new Error("OpenAI's video service returned a result without metadata.");
}

/** Move each audio clip and its label into the details; Pi tool results hold only text and images. */
function splitAudio(media: readonly HostedContent[]): {
  content: Array<TextContent | ImageContent>;
  audio: VideoViewDetails["audio"];
} {
  const content: Array<TextContent | ImageContent> = [];
  const audio: VideoViewDetails["audio"] = [];
  for (const item of media) {
    if (item.type === "audio") {
      const label = content.at(-1)?.type === "text" ? content.pop() : undefined;
      audio.push({
        label: label?.type === "text" ? label.text : "Audio",
        data: item.data,
        mimeType: item.mimeType,
      });
    } else if (item.type === "image") {
      content.push({ type: "image", data: item.data, mimeType: item.mimeType });
    } else {
      content.push({ type: "text", text: item.text });
    }
  }
  return { content, audio };
}

function requestedModalities(
  params: VideoViewParameters,
  audioAccepted: boolean,
): { modalities: VideoModality[]; audioDropped: boolean } {
  const requested = [
    ...new Set<VideoModality>(
      params.modalities ?? (audioAccepted ? ["frames", "audio"] : ["frames"]),
    ),
  ];
  if (audioAccepted || !requested.includes("audio")) {
    return { modalities: requested, audioDropped: false };
  }
  const modalities = requested.filter((modality) => modality !== "audio");
  if (modalities.length === 0) {
    throw new Error("The current model does not accept audio input. Request frames instead.");
  }
  return { modalities, audioDropped: true };
}

export default function registerVideoView(
  pi: VideoViewApi,
  resolveToolBackground: CodexToolBackgroundResolver = () => DEFAULT_CONFIG.toolBackground,
  createClient: (options: HostedVideoClientOptions) => HostedVideoClient = hostedVideoClient,
): void {
  pi.registerTool({
    name: VIDEO_VIEW_TOOL_NAME,
    label: VIDEO_VIEW_TOOL_NAME,
    description: VIDEO_VIEW_DESCRIPTION,
    promptSnippet: "View frames and hear audio of a video file",
    promptGuidelines: [
      "Use video_view to inspect MP4 or WebM videos instead of extracting frames with shell commands. It uploads the video to OpenAI, so use local tools when the user wants offline processing.",
    ],
    parameters: VIDEO_VIEW_PARAMETERS,
    executionMode: "parallel",
    renderShell: "self",
    // A codemode script receives only text and images, so a call from one would lose the audio.
    exposure: "model-only",
    // Viewing changes nothing locally, but it uploads the file to OpenAI.
    annotations: { readOnlyHint: true, openWorldHint: true },
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const model = ctx.model;
      if (!model || compatRoute(model, ctx.modelRegistry) !== "codex") {
        throw new Error("video_view is available only with an OpenAI Codex model.");
      }
      const { path, source_ref: sourceRefArgument, modalities: _modalities, ...window } = params;
      if ((path === undefined) === (sourceRefArgument === undefined)) {
        throw new Error("Provide either path or source_ref.");
      }
      const { modalities, audioDropped } = requestedModalities(params, acceptsAudioInput(model.id));
      const client = createClient({
        model,
        authentication: await codexToolAuthentication(ctx, model),
        signal,
      });

      let sourceRef = sourceRefArgument;
      let localPath: string | undefined;
      if (path !== undefined) {
        localPath = resolve(ctx.cwd, path.startsWith("@") ? path.slice(1) : path);
        onUpdate?.({
          content: [{ type: "text", text: "Uploading video…" }],
          details: { sourceRef: "", path: localPath, frameCount: 0, hasNextPage: false, audio: [] },
        });
        sourceRef = await client.upload(localPath);
      }
      if (sourceRef === undefined) throw new Error("Provide either path or source_ref.");

      const { metadata, media } = parseMetadata(
        await client.view({ source_ref: sourceRef, ...window, modalities }),
      );
      const { content, audio } = splitAudio(media);
      const notes = audioDropped
        ? "\nAudio was not requested because the current model does not accept audio input."
        : "";
      const details: VideoViewDetails = {
        sourceRef,
        frameCount: content.filter((item) => item.type === "image").length,
        hasNextPage: isString(metadata["next_cursor"]),
        audio,
      };
      if (localPath !== undefined) details.path = localPath;
      if (isNumber(metadata["duration_seconds"])) {
        details.durationSeconds = metadata["duration_seconds"];
      }
      const windowSeconds = metadata["window_seconds"];
      if (Array.isArray(windowSeconds) && windowSeconds.every(isNumber)) {
        details.windowSeconds = windowSeconds;
      }
      return {
        content: [
          {
            type: "text",
            text: `${JSON.stringify({ source_ref: sourceRef, ...metadata })}${notes}`,
          },
          ...content,
        ],
        details,
      };
    },
    renderCall(args, theme, context) {
      return renderVideoViewCall(args, theme, context, resolveToolBackground);
    },
    renderResult(result, options, theme, context) {
      return renderVideoViewResult(result, options, theme, context, resolveToolBackground);
    },
  });
}
