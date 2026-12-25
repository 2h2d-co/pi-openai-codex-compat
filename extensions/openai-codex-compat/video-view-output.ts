import type { Api, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import type { Static } from "typebox";
import { Value } from "typebox/value";
import type {
  ToolResultImageDetail,
  ToolResultOutput,
} from "./vendor/pi-ai/openai-responses-serialization.ts";
import { VIDEO_VIEW_TOOL_NAME } from "./video-view-schema.ts";

export const VIDEO_VIEW_DETAILS_SCHEMA = {
  type: "object",
  properties: {
    sourceRef: { type: "string" },
    path: { type: "string" },
    frameCount: { type: "integer" },
    durationSeconds: { type: "number" },
    windowSeconds: { type: "array", items: { type: "number" } },
    hasNextPage: { type: "boolean" },
    /**
     * Pi tool results hold only text and images, so the soundtrack travels here and joins the
     * request in {@link videoViewToolOutput}.
     */
    audio: {
      type: "array",
      items: {
        type: "object",
        properties: {
          label: { type: "string" },
          data: { type: "string" },
          mimeType: { type: "string" },
        },
        required: ["label", "data", "mimeType"],
      },
    },
  },
  required: ["sourceRef", "frameCount", "hasNextPage", "audio"],
} as const;

export type VideoViewDetails = Static<typeof VIDEO_VIEW_DETAILS_SCHEMA>;

/** The models whose Codex catalog entry lists audio input. Every other model rejects a request with audio. */
const AUDIO_INPUT_MODELS: ReadonlySet<string> = new Set(["gpt-6.3-astra"]);

export function acceptsAudioInput(modelId: string): boolean {
  return AUDIO_INPUT_MODELS.has(modelId);
}

/**
 * The request output of a `video_view` result, or `undefined` for every other result. Each frame
 * stays next to its timestamp. The audio is sent only to models that accept it, so a session that
 * switches from such a model to another one keeps working.
 */
export function videoViewToolOutput(
  model: Model<Api>,
  message: ToolResultMessage,
  imageDetail: ToolResultImageDetail,
): ToolResultOutput | undefined {
  if (
    message.toolName !== VIDEO_VIEW_TOOL_NAME ||
    message.isError ||
    !model.input.includes("image") ||
    !Value.Check(VIDEO_VIEW_DETAILS_SCHEMA, message.details)
  ) {
    return undefined;
  }
  const output: Exclude<ToolResultOutput, string> = message.content.map((item) =>
    item.type === "text"
      ? { type: "input_text", text: item.text }
      : {
          type: "input_image",
          detail: imageDetail,
          image_url: `data:${item.mimeType};base64,${item.data}`,
        },
  );
  const { audio } = message.details;
  if (audio.length === 0) return output;
  if (!acceptsAudioInput(model.id)) {
    output.push({
      type: "input_text",
      text: "This result also had audio. It is omitted because the current model does not accept audio input.",
    });
    return output;
  }
  for (const clip of audio) {
    output.push(
      { type: "input_text", text: clip.label },
      { type: "input_audio", audio_url: `data:${clip.mimeType};base64,${clip.data}` },
    );
  }
  return output;
}
