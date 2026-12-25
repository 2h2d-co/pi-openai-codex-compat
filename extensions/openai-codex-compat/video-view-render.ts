import { type Component, Container, Text } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import {
  CodexToolSurfaceComponent,
  type CodexToolBackgroundResolver,
  type RenderTheme,
} from "./codex-tool-surface.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { isString } from "./value-contracts.ts";
import { VIDEO_VIEW_DETAILS_SCHEMA } from "./video-view-output.ts";
import { VIDEO_VIEW_TOOL_NAME, type VideoViewParameters } from "./video-view-schema.ts";

type VideoViewRenderContext = { outputPad: number; isPartial: boolean; isError: boolean };

type VideoViewResult = {
  content: Array<{ type: string; text?: string }>;
  details?: unknown;
};

function seconds(value: number): string {
  return `${Number(value.toFixed(2))}s`;
}

function describeCall(args: Partial<VideoViewParameters>): string {
  const parts = [args.path ?? args.source_ref ?? ""];
  if (args.start !== undefined || args.end !== undefined) {
    parts.push(`${seconds(args.start ?? 0)}–${args.end === undefined ? "" : seconds(args.end)}`);
  }
  if (args.fps !== undefined) parts.push(`${args.fps} fps`);
  if (args.modalities !== undefined) parts.push(args.modalities.join(" + ") || "metadata");
  if (args.cursor !== undefined) parts.push("next page");
  return parts.filter(Boolean).join(" · ");
}

function resultText(result: VideoViewResult, expanded: boolean, theme: RenderTheme): string {
  const output = result.content.flatMap((item) =>
    item.type === "text" && isString(item.text) ? [item.text] : [],
  );
  const lines: string[] = [];
  if (Value.Check(VIDEO_VIEW_DETAILS_SCHEMA, result.details)) {
    const { frameCount, audio, durationSeconds, windowSeconds, hasNextPage } = result.details;
    const parts = [`${frameCount} ${frameCount === 1 ? "frame" : "frames"}`];
    if (audio.length > 0) parts.push("audio");
    const [start, end] = windowSeconds ?? [];
    if (start !== undefined && end !== undefined) {
      const total = durationSeconds === undefined ? "" : ` of ${seconds(durationSeconds)}`;
      parts.push(`${seconds(start)}–${seconds(end)}${total}`);
    }
    if (hasNextPage) parts.push("more available");
    lines.push(`${theme.fg("dim", "• ")}${theme.bold("Viewed video")}  ${parts.join(" · ")}`);
  } else {
    lines.push(theme.fg("warning", "Video result metadata unavailable"));
  }
  if (expanded) lines.push("", ...output.map((line) => theme.fg("toolOutput", line)));
  return lines.join("\n");
}

function errorText(result: VideoViewResult, theme: RenderTheme): string {
  const output = result.content.flatMap((item) => (isString(item.text) ? [item.text] : []));
  return [
    theme.bold(theme.fg("error", "✘ video_view failed")),
    ...output.map((line) => theme.fg("error", line)),
  ].join("\n");
}

export function renderVideoViewCall(
  args: Partial<VideoViewParameters>,
  theme: RenderTheme,
  context: VideoViewRenderContext,
  resolveBackground: CodexToolBackgroundResolver = () => DEFAULT_CONFIG.toolBackground,
): Component {
  const title = theme.fg("toolTitle", theme.bold(VIDEO_VIEW_TOOL_NAME));
  return new CodexToolSurfaceComponent(
    new Text(`${title}  ${theme.fg("muted", describeCall(args))}`, 0, 0),
    theme,
    {
      background: resolveBackground,
      outputPad: context.outputPad,
      status: context.isPartial ? "pending" : context.isError ? "error" : "success",
      top: true,
      bottom: context.isPartial,
    },
  );
}

export function renderVideoViewResult(
  result: VideoViewResult,
  options: { expanded: boolean; isPartial: boolean },
  theme: RenderTheme,
  context: VideoViewRenderContext,
  resolveBackground: CodexToolBackgroundResolver = () => DEFAULT_CONFIG.toolBackground,
): Component {
  if (options.isPartial) return new Container();
  const text = context.isError
    ? errorText(result, theme)
    : resultText(result, options.expanded, theme);
  return new CodexToolSurfaceComponent(new Text(text, 0, 0), theme, {
    background: resolveBackground,
    outputPad: context.outputPad,
    status: context.isError ? "error" : "success",
    top: false,
    bottom: true,
  });
}
