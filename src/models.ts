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
  capabilities?: {
    input?: { image?: boolean };
    output?: { text?: boolean; image?: boolean; audio?: boolean };
  };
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

/**
 * Model ids a text chat cannot use: image, speech, live/audio, transcription
 * and embedding models. OpenCode lists them with the rest (for example
 * google/gemini-3-pro-image), and its first-listed model became the session
 * default, so a new session could start on an image model (BOFF-25808).
 */
const NON_CHAT_MODEL_ID =
  /(^|[-_/.])(image|images|tts|live|audio|transcribe|embedding|embed|imagen|veo|dall-e|gpt-image|whisper|banana)([-_/.]|$)/i;

/** Whether a chat session can use this model: it answers in text. */
export function isChatModel(
  modelID: string,
  model: OpenCodeServerModel = {},
): boolean {
  if (NON_CHAT_MODEL_ID.test(modelID)) return false;
  return model.capabilities?.output?.text !== false;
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
      if (!modelID || !isChatModel(modelID, model)) continue;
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

/**
 * The provider keys the agent passes to the OpenCode server it manages. The
 * server runs with a curated environment and its own data folder, so a key
 * that is not in this list never reaches OpenCode, whatever the user sets.
 * `resolveCliEnv` in index.ts forwards exactly these names, and the errors
 * below suggest `vibe config --set` only for them.
 *
 * GEMINI_API_KEY and GOOGLE_API_KEY are not passed (BOFF-25808). They belong
 * to the Gemini provider; OpenCode listed its google/* models when it saw
 * GEMINI_API_KEY, but its Google provider reads GOOGLE_GENERATIVE_AI_API_KEY,
 * so every prompt failed with "Google Generative AI API key is missing".
 * The agent does not hand a key to another tool under a different name
 * without the user knowing, so OpenCode offers Google models only when it is
 * set up for Google itself.
 */
export const FORWARDED_KEY_NAMES: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENCODE_API_KEY",
];

const FORWARDED_KEYS = new Set(FORWARDED_KEY_NAMES);

/** The forwarded key OpenCode reads for each provider it knows. */
const PROVIDER_KEY_NAMES: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
  mistral: "MISTRAL_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  opencode: "OPENCODE_API_KEY",
};

/**
 * The key the agent can pass to OpenCode for a provider, or null when the
 * agent cannot pass any key for it. `providerEnv` is the provider's own list
 * of key names from OpenCode's catalog, when it is there.
 */
export function forwardedKeyNameFor(
  providerID: string,
  providerEnv: readonly string[] = [],
): string | null {
  return (
    PROVIDER_KEY_NAMES[providerID] ??
    providerEnv.find((name) => FORWARDED_KEYS.has(name)) ??
    null
  );
}

function setKeyStep(keyName: string): string {
  return `set ${keyName} on the agent with \`vibe config --set ${keyName}\` (it asks for the value), then start a new session`;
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
  /**
   * The forwarded keys (FORWARDED_KEY_NAMES) that are set on this agent.
   * Null when OpenCode runs at OPENCODE_URL, a server the agent does not
   * start, so keys are set on that server. Left out when not known.
   */
  keysSet?: ReadonlySet<string> | null;
}

/**
 * A failed `POST /session/{id}/message` as a sentence with the cause and the
 * next step, instead of OpenCode's raw "Unexpected server error".
 */
export function describePromptFailure(failure: PromptFailure): string {
  const { status, body, model, catalog, keysSet } = failure;
  const parsed = parseOpenCodeError(body);
  const defaultHint = catalog?.defaultModel
    ? ` OpenCode's default model on this agent is ${catalog.defaultModel}.`
    : "";

  if (model && catalog) {
    const { providerID, modelID } = splitOpenCodeModel(model);
    const provider = catalog.providers.find((p) => p.id === providerID);
    const examples = usableExamples(catalog, provider ? providerID : undefined);
    if (!provider) {
      const choose = `choose a model OpenCode can use now${examples ? ` (${examples})` : ""}, or leave the model empty for its default`;
      if (keysSet === null) {
        return (
          `OpenCode cannot use the model ${model}: the OpenCode server at OPENCODE_URL has no API key or sign-in for the provider '${providerID}'. ` +
          `Next step: ${choose}; to use ${providerID}, set its key on that server and restart it.`
        );
      }
      const keyName = forwardedKeyNameFor(providerID);
      if (!keyName) {
        return (
          `OpenCode cannot use the model ${model}: it has no API key or sign-in for the provider '${providerID}' on this agent, ` +
          `and this agent cannot pass a key for '${providerID}' to OpenCode (it passes only ${FORWARDED_KEY_NAMES.join(", ")}). ` +
          `Next step: ${choose}, or a model of a provider whose key the agent passes.`
        );
      }
      if (keysSet?.has(keyName)) {
        return (
          `OpenCode cannot use the model ${model}: ${keyName} is set on this agent, but OpenCode does not offer the provider '${providerID}' with it. ` +
          `Next step: check that the key is valid (\`vibe config --set ${keyName}\` replaces it), start a new session, or ${choose}.`
        );
      }
      return (
        `OpenCode cannot use the model ${model}: it has no API key or sign-in for the provider '${providerID}' on this agent. ` +
        `Next step: ${choose}; to use ${providerID}, ${setKeyStep(keyName)}.`
      );
    }
    if (!provider.modelIDs.includes(modelID)) {
      const choose = `choose one of the ${provider.name} models it lists${examples ? ` (${examples})` : ""}, or leave the model empty for its default`;
      const keyName =
        keysSet === null ? null : forwardedKeyNameFor(providerID, provider.env);
      if (keyName && !keysSet?.has(keyName)) {
        // Without the provider's key OpenCode lists only the models it offers
        // for free (OpenCode Zen's paid models need OPENCODE_API_KEY), so a
        // real model can be missing from the list for that reason alone.
        const cause = keysSet
          ? `${keyName} is not set on this agent, so OpenCode lists only the ${provider.name} models it offers without a key`
          : `if '${modelID}' needs ${keyName}, OpenCode does not list it until the key is set`;
        return (
          `OpenCode has no model '${modelID}' it can use for ${provider.name}: ${cause}. ` +
          `Next step: to use ${modelID}, ${setKeyStep(keyName)}; or ${choose}.${defaultHint}`
        );
      }
      return (
        `OpenCode has no model '${modelID}' for ${provider.name}. ` +
        `Next step: ${choose}.${defaultHint}`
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
