import { isString } from "./value-contracts.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { CODEX_PROVIDER } from "./codex-identifiers.ts";
import { isJsonValue, isObject, type JsonRecord } from "./codex-protocol.ts";
import type { GrammarToolInputProperties } from "./compaction-checkpoint.ts";
import { stableResponsesJson } from "./responses-replay.ts";

/**
 * Custom session entry holding the exact tool declarations a turn request sent.
 * Pi's transcript declares every active tool, but Pi removes some from requests
 * (codemode `only` mode) and other extensions can edit the request. Native
 * compaction declares these saved tools so it shares the turns' prompt-cache
 * prefix, also after a resume or a branch switch.
 */
export const REQUEST_TOOLS_ENTRY_TYPE = "openai-codex-compat-request-tools";
export const REQUEST_TOOLS_FORMAT_VERSION = 1;

export type RequestToolsData = {
  kind: typeof REQUEST_TOOLS_ENTRY_TYPE;
  version: typeof REQUEST_TOOLS_FORMAT_VERSION;
  modelId: string;
  /** The provider the request went to. Entries without one went to `openai-codex`. */
  provider: string;
  tools: JsonRecord[];
  /** Input properties of grammar tools, which replayed history encodes as custom tool calls. */
  grammarToolInputProperties: Array<[string, string]>;
};

/** The model a request went to. */
export type RequestToolsModel = Pick<Model<Api>, "id" | "provider">;

export type RequestTools = {
  tools: JsonRecord[];
  grammarToolInputProperties: GrammarToolInputProperties;
};

export function requestToolsData(
  model: RequestToolsModel,
  tools: readonly JsonRecord[],
  grammarToolInputProperties: GrammarToolInputProperties,
): RequestToolsData {
  return {
    kind: REQUEST_TOOLS_ENTRY_TYPE,
    version: REQUEST_TOOLS_FORMAT_VERSION,
    modelId: model.id,
    provider: model.provider,
    tools: tools.map((tool) => structuredClone(tool)),
    grammarToolInputProperties: [...grammarToolInputProperties].toSorted(([left], [right]) =>
      left.localeCompare(right),
    ),
  };
}

function parseRequestTools(value: unknown): RequestToolsData | undefined {
  if (
    !isObject(value) ||
    value.kind !== REQUEST_TOOLS_ENTRY_TYPE ||
    value.version !== REQUEST_TOOLS_FORMAT_VERSION ||
    !isString(value.modelId) ||
    (value["provider"] !== undefined && !isString(value["provider"])) ||
    !Array.isArray(value["tools"]) ||
    !Array.isArray(value["grammarToolInputProperties"])
  ) {
    return undefined;
  }
  const tools: JsonRecord[] = [];
  for (const tool of value["tools"]) {
    if (!isObject(tool) || !isJsonValue(tool)) return undefined;
    tools.push(structuredClone(tool));
  }
  const properties: Array<[string, string]> = [];
  for (const pair of value["grammarToolInputProperties"]) {
    if (!Array.isArray(pair) || pair.length !== 2) return undefined;
    const [name, property] = pair;
    if (!isString(name) || !isString(property)) return undefined;
    properties.push([name, property]);
  }
  return {
    kind: REQUEST_TOOLS_ENTRY_TYPE,
    version: REQUEST_TOOLS_FORMAT_VERSION,
    modelId: value.modelId,
    provider: isString(value["provider"]) ? value["provider"] : CODEX_PROVIDER,
    tools,
    grammarToolInputProperties: properties,
  };
}

/**
 * The tools of the branch's latest request to a model. Entries that do not
 * parse, such as a format a later version wrote, are skipped.
 */
export function latestRequestTools(
  branch: readonly SessionEntry[],
  model: RequestToolsModel,
): RequestTools | undefined {
  const data = latestRequestToolsData(branch, model);
  return data
    ? { tools: data.tools, grammarToolInputProperties: new Map(data.grammarToolInputProperties) }
    : undefined;
}

function latestRequestToolsData(
  branch: readonly SessionEntry[],
  model: RequestToolsModel,
): RequestToolsData | undefined {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry?.type !== "custom" || entry.customType !== REQUEST_TOOLS_ENTRY_TYPE) continue;
    const data = parseRequestTools(entry.data);
    if (data?.modelId === model.id && data.provider === model.provider) return data;
  }
  return undefined;
}

/** Whether a request's tools differ from the branch's latest saved tools for its model. */
export function requestToolsChanged(
  branch: readonly SessionEntry[],
  data: RequestToolsData,
): boolean {
  const latest = latestRequestToolsData(branch, { id: data.modelId, provider: data.provider });
  return latest === undefined || stableResponsesJson(latest) !== stableResponsesJson(data);
}
