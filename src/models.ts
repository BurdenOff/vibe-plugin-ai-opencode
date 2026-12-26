/**
 * The models OpenCode can use on this agent, and errors that name the cause
 * of a failed prompt (BOFF-35901).
 *
 * OpenCode's server answers `GET /config/providers` with the providers it can
 * use right now (signed in, or holding an API key, plus its free `opencode`
 * models) and each provider's default model. The web app's model picker and
 * the New Session default come from that list, not from a fixed table, so a
 * machine without any model keys gets OpenCode's free default instead of a
 * model it cannot call.
 *
 * When a prompt names a model OpenCode cannot use, its server answers HTTP 500
 * `UnknownError` ("Unexpected server error") and keeps the real reason
 * (`ProviderModelNotFoundError`) in its own log. `describePromptFailure`
 * compares the model with that list and says why, and what to do next.
 */

/** A model in OpenCode's `GET /config/providers` answer (fields we read). */
interface OpenCodeServerModel {
  id?: string;
  name?: string;
  capabilities?: { input?: { image?: boolean } };
  cost?: { input?: number; output?: number };
  limit?: { context?: number; output?: number };
}

/** OpenCode's `GET /config/providers` answer (fields we read). */
export interface OpenCodeProvidersResponse {
  providers?: Array<{
    id?: string;
    name?: string;
    env?: string[];
    models?: Record<string, OpenCodeServerModel>;
  }>;
  default?: Record<string, string>;
}

export interface OpenCodeCatalogModel {
  /** `provider/model`, the id a session sends. */
  id: string;
  providerID: string;
  modelID: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  inputPricePerMToken: number;
  outputPricePerMToken: number;
}

export interface OpenCodeCatalogProvider {
  id: string;
  name: string;
  /** Environment variables OpenCode reads the provider's key from. */
  env: string[];
  modelIDs: string[];
}

export interface OpenCodeModelCatalog {
  providers: OpenCodeCatalogProvider[];
  models: OpenCodeCatalogModel[];
  /**
   * The model a session gets without choosing one: the default of the first
   * provider OpenCode lists (its free `opencode` provider when no other
   * provider has a key), as `provider/model`. Null when nothing is usable.
   */
  defaultModel: string | null;
}

/** The model entry the agent's `/api/ai/models/opencode` route returns. */
export interface OpenCodeModelInfo {
  id: string;
  name: string;
  provider: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  supportsStreaming: boolean;
  inputPricePerMToken: number;
  outputPricePerMToken: number;
  /** Set on the model a new session should start with. */
  isDefault?: boolean;
}

/**
 * Model values that mean "no model chosen": OpenCode then uses its own
 * default. The web app falls back to `default` when it could not load the
 * model list, and stats report `opencode-default` for such replies.
 */
const NO_MODEL_VALUES = new Set(["", "default", "opencode-default"]);

export function normalizeRequestedModel(model: string | undefined): string {
  const trimmed = (model ?? "").trim();
  return NO_MODEL_VALUES.has(trimmed.toLowerCase()) ? "" : trimmed;
}

/**
 * Split a `provider/model` id into the `{ providerID, modelID }` shape the
 * OpenCode server expects. The provider is the first segment; everything after
 * the first `/` is the model id (model ids can themselves contain slashes,
 * e.g. `openrouter/openai/gpt-4o-mini`).
 */
export function splitOpenCodeModel(model: string): {
  providerID: string;
  modelID: string;
} {
  const slash = model.indexOf("/");
  if (slash === -1) return { providerID: "opencode", modelID: model };
  return {
    providerID: model.slice(0, slash),
    modelID: model.slice(slash + 1),
  };
}

function finiteOrZero(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Read OpenCode's `GET /config/providers` answer into a model catalog. */
export function parseModelCatalog(
  body: OpenCodeProvidersResponse,
): OpenCodeModelCatalog {
  const providers: OpenCodeCatalogProvider[] = [];
  const models: OpenCodeCatalogModel[] = [];
  const defaults = body.default ?? {};
  let defaultModel: string | null = null;

  for (const provider of body.providers ?? []) {
    const providerID = provider.id?.trim();
    if (!providerID) continue;
    const entries = Object.entries(provider.models ?? {});
    const modelIDs: string[] = [];
    // The provider's default first, then OpenCode's own order.
    const preferred = defaults[providerID];
    entries.sort(([a], [b]) => {
      if (a === preferred) return -1;
      if (b === preferred) return 1;
      return 0;
    });
    for (const [key, model] of entries) {
      const modelID = (model.id ?? key).trim();
      if (!modelID) continue;
      modelIDs.push(modelID);
      models.push({
        id: `${providerID}/${modelID}`,
        providerID,
        modelID,
        name: model.name?.trim() || modelID,
        contextWindow: finiteOrZero(model.limit?.context),
        maxOutputTokens: finiteOrZero(model.limit?.output),
        supportsVision: model.capabilities?.input?.image === true,
        inputPricePerMToken: finiteOrZero(model.cost?.input),
        outputPricePerMToken: finiteOrZero(model.cost?.output),
      });
    }
    if (modelIDs.length === 0) continue;
    providers.push({
      id: providerID,
      name: provider.name?.trim() || providerID,
      env: (provider.env ?? []).filter((name) => typeof name === "string"),
      modelIDs,
    });
    if (defaultModel === null) {
      const fallback = modelIDs[0];
      const chosen =
        preferred && modelIDs.includes(preferred) ? preferred : fallback;
      if (chosen) defaultModel = `${providerID}/${chosen}`;
    }
  }

  return { providers, models, defaultModel };
}

/**
 * The model list for the agent's model route: the default first and marked,
 * then every other model OpenCode can use.
 */
export function catalogToModelInfos(
  catalog: OpenCodeModelCatalog,
  providerName: string,
): OpenCodeModelInfo[] {
  const infos = catalog.models.map((model): OpenCodeModelInfo => ({
    id: model.id,
    name:
      model.id === catalog.defaultModel
        ? `${model.name} (OpenCode default)`
        : model.name,
    provider: providerName,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    supportsVision: model.supportsVision,
    supportsStreaming: true,
    inputPricePerMToken: model.inputPricePerMToken,
    outputPricePerMToken: model.outputPricePerMToken,
    ...(model.id === catalog.defaultModel ? { isDefault: true } : {}),
  }));
  const index = infos.findIndex((info) => info.isDefault === true);
  if (index > 0) {
    const [entry] = infos.splice(index, 1);
    if (entry) infos.unshift(entry);
  }
  return infos;
}

/** OpenCode's error body: `{ name, data: { message, ref } }`. */
export function parseOpenCodeError(text: string): {
  name?: string;
  message?: string;
  ref?: string;
} {
  try {
    const parsed = JSON.parse(text) as {
      name?: unknown;
      message?: unknown;
      data?: { message?: unknown; ref?: unknown };
    };
    const pick = (value: unknown): string | undefined =>
      typeof value === "string" && value.trim() ? value.trim() : undefined;
    const name = pick(parsed.name);
    const message = pick(parsed.data?.message) ?? pick(parsed.message);
    const ref = pick(parsed.data?.ref);
    return {
      ...(name ? { name } : {}),
      ...(message ? { message } : {}),
      ...(ref ? { ref } : {}),
    };
  } catch {
    const message = text.trim().slice(0, 300);
    return message ? { message } : {};
  }
}

/** Environment variable names OpenCode reads a provider's key from. */
const KNOWN_KEY_NAMES: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  google: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  mistral: "MISTRAL_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  opencode: "OPENCODE_API_KEY",
};

function keyNameFor(providerID: string): string {
  return (
    KNOWN_KEY_NAMES[providerID] ??
    `${providerID.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`
  );
}

function usableExamples(
  catalog: OpenCodeModelCatalog,
  providerID?: string,
): string {
  const pool = providerID
    ? catalog.models.filter((m) => m.providerID === providerID)
    : catalog.models;
  const ids = pool.map((m) => m.id);
  const ordered =
    !providerID && catalog.defaultModel
      ? [
          catalog.defaultModel,
          ...ids.filter((id) => id !== catalog.defaultModel),
        ]
      : ids;
  const shown = ordered.slice(0, 4);
  if (shown.length === 0) return "";
  const more = ordered.length > shown.length ? ", ..." : "";
  return `${shown.join(", ")}${more}`;
}

export interface PromptFailure {
  status: number;
  body: string;
  /** The model the prompt asked for, `provider/model`; empty for the default. */
  model: string;
  /** What OpenCode can use now, or null when it could not be read. */
  catalog: OpenCodeModelCatalog | null;
}

/**
 * A failed `POST /session/{id}/message` as a sentence with the cause and the
 * next step, instead of OpenCode's raw "Unexpected server error".
 */
export function describePromptFailure(failure: PromptFailure): string {
  const { status, body, model, catalog } = failure;
  const parsed = parseOpenCodeError(body);
  const defaultHint = catalog?.defaultModel
    ? ` OpenCode's default model on this agent is ${catalog.defaultModel}.`
    : "";

  if (model && catalog) {
    const { providerID, modelID } = splitOpenCodeModel(model);
    const provider = catalog.providers.find((p) => p.id === providerID);
    if (!provider) {
      const keyName = keyNameFor(providerID);
      const examples = usableExamples(catalog);
      return (
        `OpenCode cannot use the model ${model}: it has no API key or sign-in for the provider '${providerID}' on this agent. ` +
        `Next step: choose a model OpenCode can use now${examples ? ` (${examples})` : ""}, or leave the model empty for its default; ` +
        `to use ${providerID}, set ${keyName} on the agent with \`vibe config --set ${keyName}\` (it asks for the value), then start a new session.`
      );
    }
    if (!provider.modelIDs.includes(modelID)) {
      const examples = usableExamples(catalog, providerID);
      return (
        `OpenCode has no model '${modelID}' for ${provider.name}. ` +
        `Next step: choose one of the ${provider.name} models it lists${examples ? ` (${examples})` : ""}, or leave the model empty for its default.${defaultHint}`
      );
    }
  }

  const detail = [
    `HTTP ${status}`,
    parsed.name,
    parsed.message,
    parsed.ref ? `ref ${parsed.ref}` : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  const logHint = parsed.ref
    ? ` The ref ${parsed.ref} is in OpenCode's log (opencode/log under the agent's OpenCode data folder).`
    : "";
  return (
    `OpenCode could not answer (${detail}). ` +
    `Next step: try again${model ? " with OpenCode's default model (leave the model empty)" : ""}, ` +
    `or run \`vibe ai check\` to see whether OpenCode is ready.${defaultHint}${logHint}`
  );
}
