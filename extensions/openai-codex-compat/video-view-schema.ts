import type { Static } from "typebox";

export const VIDEO_VIEW_TOOL_NAME = "video_view";

export const VIDEO_MODALITY_SCHEMA = { enum: ["frames", "audio"] } as const;

export type VideoModality = Static<typeof VIDEO_MODALITY_SCHEMA>;

/** The arguments of OpenAI's hosted `video_view`, plus `path` for a local file. */
export const VIDEO_VIEW_PARAMETERS = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description:
        "Path to a local MP4 or WebM file. It is uploaded to OpenAI. Use it once per video, then pass the returned source_ref.",
    },
    source_ref: {
      type: "string",
      description: "The exact source_ref an earlier video_view result returned for this video.",
    },
    start: {
      type: "number",
      minimum: 0,
      description: "Inclusive start in seconds. Defaults to 0.",
    },
    end: {
      type: "number",
      exclusiveMinimum: 0,
      description: "Exclusive end in seconds. Defaults to up to ten minutes after start.",
    },
    fps: {
      type: "number",
      exclusiveMinimum: 0,
      maximum: 60,
      description: "Frames to sample per second of video. Defaults to 1.",
    },
    resolution: {
      type: "integer",
      minimum: 16,
      maximum: 2048,
      description: "Maximum short side of each frame in pixels. Defaults to 360.",
    },
    modalities: {
      type: "array",
      items: VIDEO_MODALITY_SCHEMA,
      description:
        "What to return. Use an empty list for metadata only. Defaults to frames, plus audio when the model accepts audio.",
    },
    cursor: {
      type: "string",
      description:
        "next_cursor from the previous page. Keep source_ref and every other argument the same.",
    },
  },
  additionalProperties: false,
} as const;

export type VideoViewParameters = Static<typeof VIDEO_VIEW_PARAMETERS>;
