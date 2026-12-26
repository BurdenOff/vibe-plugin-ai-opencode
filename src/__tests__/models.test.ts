import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { OpenCodeSdkAdapter } from "../index.js";
import {
  catalogToModelInfos,
  describePromptFailure,
  normalizeRequestedModel,
  parseModelCatalog,
  parseOpenCodeError,
  splitOpenCodeModel,
  type OpenCodeProvidersResponse,
} from "../models.js";

// BOFF-35901: the model list comes from OpenCode, and a model it cannot use
// fails with the cause and the next step.

/** OpenCode 1.19.6 on a machine without model keys (trimmed). */
const NO_KEYS: OpenCodeProvidersResponse = {
  providers: [
    {
      id: "opencode",
      name: "OpenCode",
      env: ["OPENCODE_API_KEY"],
      models: {
        "nemotron-3.5-lightning-free": {
          id: "nemotron-3.5-lightning-free",
          name: "Nemotron Lightning (free)",
          limit: { context: 128000, output: 8000 },
          cost: { input: 0, output: 0 },
        },
        "big-pickle": {
          id: "big-pickle",
          name: "Big Pickle",
          capabilities: { input: { image: false } },
          limit: { context: 200000, output: 32000 },
          cost: { input: 0, output: 0 },
        },
      },
    },
  ],
  default: { opencode: "big-pickle" },
};

const WITH_ANTHROPIC: OpenCodeProvidersResponse = {
  providers: [
    {
      id: "anthropic",
      name: "Anthropic",
      env: ["ANTHROPIC_API_KEY"],
      models: {
        "claude-sonnet-4-6": {
          name: "Claude Sonnet 4.6",
          capabilities: { input: { image: true } },
          cost: { input: 3, output: 15 },
        },
      },
    },
    ...(NO_KEYS.providers ?? []),
  ],
  default: { anthropic: "claude-sonnet-4-6", opencode: "big-pickle" },
};

const UNKNOWN_500 = JSON.stringify({
  name: "UnknownError",
  data: {
    message: "Unexpected server error. Check server logs for details.",
    ref: "err_78fd1a46",
  },
});

describe("normalizeRequestedModel", () => {
  it("treats empty, default and the stats label as no model", () => {
    for (const value of [
      undefined,
      "",
      "  ",
      "default",
      "Default",
      "opencode-default",
    ]) {
      expect(normalizeRequestedModel(value)).toBe("");
    }
    expect(normalizeRequestedModel(" opencode/big-pickle ")).toBe(
      "opencode/big-pickle",
    );
  });
});

describe("splitOpenCodeModel", () => {
  it("splits at the first slash and defaults the provider", () => {
    expect(splitOpenCodeModel("openrouter/openai/gpt-4o-mini")).toEqual({
      providerID: "openrouter",
      modelID: "openai/gpt-4o-mini",
    });
    expect(splitOpenCodeModel("big-pickle")).toEqual({
      providerID: "opencode",
      modelID: "big-pickle",
    });
  });
});

describe("parseModelCatalog", () => {
  it("reads the usable models with OpenCode's default first", () => {
    const catalog = parseModelCatalog(NO_KEYS);
    expect(catalog.defaultModel).toBe("opencode/big-pickle");
    expect(catalog.models.map((m) => m.id)).toEqual([
      "opencode/big-pickle",
      "opencode/nemotron-3.5-lightning-free",
    ]);
    expect(catalog.models[0]).toMatchObject({
      name: "Big Pickle",
      contextWindow: 200000,
      maxOutputTokens: 32000,
      supportsVision: false,
    });
    expect(catalog.providers).toEqual([
      {
        id: "opencode",
        name: "OpenCode",
        env: ["OPENCODE_API_KEY"],
        modelIDs: ["big-pickle", "nemotron-3.5-lightning-free"],
      },
    ]);
  });

  it("takes the first provider's default, keys from the map name", () => {
    const catalog = parseModelCatalog(WITH_ANTHROPIC);
    expect(catalog.defaultModel).toBe("anthropic/claude-sonnet-4-6");
    expect(catalog.models[0]).toMatchObject({
      id: "anthropic/claude-sonnet-4-6",
      supportsVision: true,
      inputPricePerMToken: 3,
      outputPricePerMToken: 15,
    });
  });

  it("skips providers without models and handles an empty answer", () => {
    expect(
      parseModelCatalog({
        providers: [{ id: "x", models: {} }, { name: "no id" }],
      }),
    ).toEqual({ providers: [], models: [], defaultModel: null });
    expect(parseModelCatalog({})).toEqual({
      providers: [],
      models: [],
      defaultModel: null,
    });
  });

  it("falls back to the first model when the default is not listed", () => {
    const catalog = parseModelCatalog({
      providers: NO_KEYS.providers,
      default: { opencode: "gone" },
    });
    expect(catalog.defaultModel).toBe("opencode/nemotron-3.5-lightning-free");
  });
});

describe("catalogToModelInfos", () => {
  it("marks the default and puts it first", () => {
    const infos = catalogToModelInfos(
      parseModelCatalog(WITH_ANTHROPIC),
      "opencode",
    );
    expect(infos[0]).toMatchObject({
      id: "anthropic/claude-sonnet-4-6",
      name: "Claude Sonnet 4.6 (OpenCode default)",
      provider: "opencode",
      isDefault: true,
      supportsStreaming: true,
    });
    expect(infos.filter((i) => i.isDefault)).toHaveLength(1);
    expect(infos.map((i) => i.id)).toContain("opencode/big-pickle");
  });

  it("moves a default that is not first to the top", () => {
    const catalog = parseModelCatalog(NO_KEYS);
    catalog.defaultModel = "opencode/nemotron-3.5-lightning-free";
    expect(catalogToModelInfos(catalog, "opencode")[0]?.id).toBe(
      "opencode/nemotron-3.5-lightning-free",
    );
  });
});

describe("parseOpenCodeError", () => {
  it("reads name, message and ref", () => {
    expect(parseOpenCodeError(UNKNOWN_500)).toEqual({
      name: "UnknownError",
      message: "Unexpected server error. Check server logs for details.",
      ref: "err_78fd1a46",
    });
  });

  it("keeps plain text and empty bodies", () => {
    expect(parseOpenCodeError("Bad Gateway")).toEqual({
      message: "Bad Gateway",
    });
    expect(parseOpenCodeError("")).toEqual({});
    expect(parseOpenCodeError('{"message":"x"}')).toEqual({ message: "x" });
  });
});

describe("describePromptFailure", () => {
  const catalog = parseModelCatalog(NO_KEYS);

  it("names the missing key and the next step for an unusable provider", () => {
    const text = describePromptFailure({
      status: 500,
      body: UNKNOWN_500,
      model: "anthropic/claude-sonnet-4-20250514",
      catalog,
    });
    expect(text).toContain(
      "OpenCode cannot use the model anthropic/claude-sonnet-4-20250514: it has no API key or sign-in for the provider 'anthropic'",
    );
    expect(text).toContain(
      "Next step: choose a model OpenCode can use now (opencode/big-pickle",
    );
    expect(text).toContain("`vibe config --set ANTHROPIC_API_KEY`");
    expect(text).not.toContain("Unexpected server error");
  });

  it("derives a key name for a provider it does not know", () => {
    expect(
      describePromptFailure({
        status: 500,
        body: UNKNOWN_500,
        model: "fireworks-ai/some-model",
        catalog,
      }),
    ).toContain("FIREWORKS_AI_API_KEY");
  });

  it("names the provider's models for an unknown model of a usable provider", () => {
    const text = describePromptFailure({
      status: 500,
      body: UNKNOWN_500,
      model: "opencode/gpt-5.5",
      catalog,
    });
    expect(text).toContain("OpenCode has no model 'gpt-5.5' for OpenCode.");
    expect(text).toContain(
      "(opencode/big-pickle, opencode/nemotron-3.5-lightning-free)",
    );
    expect(text).toContain(
      "OpenCode's default model on this agent is opencode/big-pickle.",
    );
  });

  it("reports OpenCode's own error with the ref when the model is usable", () => {
    const text = describePromptFailure({
      status: 500,
      body: UNKNOWN_500,
      model: "opencode/big-pickle",
      catalog,
    });
    expect(text).toContain(
      "OpenCode could not answer (HTTP 500, UnknownError, Unexpected server error. Check server logs for details., ref err_78fd1a46).",
    );
    expect(text).toContain("leave the model empty");
    expect(text).toContain("The ref err_78fd1a46 is in OpenCode's log");
  });

  it("still gives a next step without a model or a model list", () => {
    const text = describePromptFailure({
      status: 502,
      body: "",
      model: "",
      catalog: null,
    });
    expect(text).toBe(
      "OpenCode could not answer (HTTP 502). Next step: try again, or run `vibe ai check` to see whether OpenCode is ready.",
    );
  });
});

describe("OpenCodeSdkAdapter against an OpenCode-shaped server", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  let baseUrl = "";
  let providerReads = 0;
  const messageBodies: Array<Record<string, unknown>> = [];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/config/providers") {
          providerReads += 1;
          return Response.json(NO_KEYS);
        }
        if (url.pathname === "/session" && req.method === "POST") {
          return Response.json({ id: "ses_1" });
        }
        if (url.pathname === "/session/ses_1/message") {
          const body = (await req.json()) as Record<string, unknown>;
          messageBodies.push(body);
          const model = body["model"] as { providerID?: string } | undefined;
          if (model && model.providerID !== "opencode") {
            return new Response(UNKNOWN_500, { status: 500 });
          }
          return Response.json({
            info: { modelID: "big-pickle", tokens: { input: 5, output: 1 } },
            parts: [{ type: "text", text: "PONG" }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server?.stop(true);
  });

  const config = { name: "t", agentType: "opencode", model: "" };

  it("lists the models OpenCode can use, default first, and reuses the read", async () => {
    const adapter = new OpenCodeSdkAdapter(async () => baseUrl);
    const before = providerReads;
    const models = await adapter.listModels();
    expect(models[0]).toMatchObject({
      id: "opencode/big-pickle",
      isDefault: true,
    });
    expect(models.some((m) => m.id.startsWith("anthropic/"))).toBe(false);
    await adapter.listModels();
    expect(providerReads - before).toBe(1);
  });

  it("sends no model for `default`, so OpenCode uses its own", async () => {
    const adapter = new OpenCodeSdkAdapter(async () => baseUrl);
    const result = await adapter.sendPrompt(
      "Reply PONG",
      "default",
      config,
      "ses_1",
    );
    expect(result.content).toBe("PONG");
    expect(messageBodies.at(-1)?.["model"]).toBeUndefined();
    expect(result.metadata?.["model"]).toBe("big-pickle");
  });

  it("explains a model OpenCode cannot use instead of the raw 500", async () => {
    const adapter = new OpenCodeSdkAdapter(async () => baseUrl);
    let message = "";
    try {
      await adapter.sendPrompt(
        "Reply PONG",
        "anthropic/claude-sonnet-4-20250514",
        config,
        "ses_1",
      );
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain(
      "no API key or sign-in for the provider 'anthropic'",
    );
    expect(message).toContain("opencode/big-pickle");
    expect(messageBodies.at(-1)?.["model"]).toEqual({
      providerID: "anthropic",
      modelID: "claude-sonnet-4-20250514",
    });
  });

  it("says so when OpenCode cannot list its models", async () => {
    const adapter = new OpenCodeSdkAdapter(async () => `${baseUrl}/nowhere`);
    await expect(adapter.listModels()).rejects.toThrow(
      "OpenCode did not list its models (HTTP 404)",
    );
  });
});
