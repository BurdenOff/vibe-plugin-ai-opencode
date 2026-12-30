/**
 * BOFF-25846: OpenCode permission-mode enforcement tests.
 *
 * Verifies:
 *  - `plan` mode restricts OpenCode to read-only via BOTH server env
 *    (`OPENCODE_PERMISSION` + `OPENCODE_CONFIG_CONTENT`) AND per-message
 *    `agent: "plan"` + `tools: { write: false, edit: false, patch: false, bash: false }`.
 *  - `acceptEdits` allows edits and refuses bash, never "ask" (`agent: "build"`,
 *    BOFF-36881: nothing answers an OpenCode permission request).
 *  - `fullAuto` allows all actions (`agent: "build"`).
 *  - Unsupported permissionMode values throw (never silently downgrade `plan`).
 *  - Switching permissionMode changes env fingerprint (restarting managed server)
 *    and exposes accurate `supportedPermissionModes` on provider & capabilities.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  OpenCodeSdkAdapter,
  SUPPORTED_PERMISSION_MODES,
  buildMessagePermissionPayload,
  buildPermissionEnv,
  computeEnvFingerprint,
  createPlugin,
  normalizePermissionMode,
} from "../index.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("BOFF-25846: OpenCode permissionMode enforcement", () => {
  it("declares supportedPermissionModes on provider and capabilities", () => {
    const plugin = createPlugin({ name: "test", dataDir: "/tmp" });
    const provider = plugin.providers!.ai!;

    expect(provider.getSupportedPermissionModes?.()).toEqual([
      "plan",
      "acceptEdits",
      "fullAuto",
    ]);
    expect(provider.getSupportedPermissionModes?.("cli")).toEqual([
      "plan",
      "acceptEdits",
      "fullAuto",
    ]);
    expect(provider.getSupportedPermissionModes?.("sdk")).toEqual([
      "plan",
      "acceptEdits",
      "fullAuto",
    ]);
    expect(provider.getCapabilities?.().supportedPermissionModes).toEqual(
      Array.from(SUPPORTED_PERMISSION_MODES),
    );
    expect(provider.getCapabilities?.().mcpSupport).toBe(false);
  });

  it("enforces read-only permissions in plan mode via env and message payload", () => {
    const env = buildPermissionEnv("plan");
    const perm = JSON.parse(env["OPENCODE_PERMISSION"]!) as Record<
      string,
      string
    >;
    expect(perm).toEqual({
      edit: "deny",
      write: "deny",
      patch: "deny",
      bash: "deny",
    });

    const cfg = JSON.parse(env["OPENCODE_CONFIG_CONTENT"]!) as {
      permission: Record<string, string>;
      permissions: Array<{ action: string; resource: string; effect: string }>;
      agent: { plan: { permission: Record<string, string> } };
    };
    expect(cfg.permission.edit).toBe("deny");
    expect(cfg.permission.bash).toBe("deny");
    expect(cfg.agent.plan.permission.write).toBe("deny");
    expect(
      cfg.permissions.some((p) => p.action === "edit" && p.effect === "deny"),
    ).toBe(true);
    expect(
      cfg.permissions.some((p) => p.action === "bash" && p.effect === "deny"),
    ).toBe(true);

    const payload = buildMessagePermissionPayload("plan");
    expect(payload).toEqual({
      agent: "plan",
      tools: { write: false, edit: false, patch: false, bash: false },
    });
  });

  it("maps acceptEdits and fullAuto to distinct env fingerprints and build agent", () => {
    const planEnv = buildPermissionEnv("plan");
    const acceptEnv = buildPermissionEnv("acceptEdits");
    const fullAutoEnv = buildPermissionEnv("fullAuto");

    expect(computeEnvFingerprint(planEnv)).not.toBe(
      computeEnvFingerprint(acceptEnv),
    );
    expect(computeEnvFingerprint(acceptEnv)).not.toBe(
      computeEnvFingerprint(fullAutoEnv),
    );

    expect(JSON.parse(acceptEnv["OPENCODE_PERMISSION"]!)).toEqual({
      edit: "allow",
      write: "allow",
      patch: "allow",
      bash: "deny",
    });
    expect(JSON.parse(fullAutoEnv["OPENCODE_PERMISSION"]!)).toEqual({
      "*": "allow",
      edit: "allow",
      write: "allow",
      patch: "allow",
      bash: "allow",
    });

    expect(buildMessagePermissionPayload("acceptEdits")).toEqual({
      agent: "build",
    });
    expect(buildMessagePermissionPayload("fullAuto")).toEqual({
      agent: "build",
    });
  });

  it("never leaves a permission rule on ask, in any mode or OpenCode version (BOFF-36881)", () => {
    for (const mode of SUPPORTED_PERMISSION_MODES) {
      for (const cliMajor of [1, 2, null]) {
        const env = buildPermissionEnv(mode, cliMajor);
        expect(env["OPENCODE_PERMISSION"]).not.toContain('"ask"');
        expect(env["OPENCODE_CONFIG_CONTENT"]).not.toContain('"ask"');
      }
    }
  });

  it("refuses shell commands in acceptEdits for OpenCode 1.x and 2.x rules (BOFF-36881)", () => {
    const v1 = JSON.parse(
      buildPermissionEnv("acceptEdits", 1)["OPENCODE_CONFIG_CONTENT"]!,
    ) as { permission: Record<string, string>; permissions?: unknown };
    expect(v1.permission).toEqual({
      edit: "allow",
      write: "allow",
      patch: "allow",
      bash: "deny",
    });
    expect(v1.permissions).toBeUndefined();

    const v2 = JSON.parse(
      buildPermissionEnv("acceptEdits", 2)["OPENCODE_CONFIG_CONTENT"]!,
    ) as {
      permission: Record<string, string>;
      permissions: Array<{ action: string; resource: string; effect: string }>;
    };
    expect(v2.permission.bash).toBe("deny");
    expect(v2.permissions).toContainEqual({
      action: "bash",
      resource: "*",
      effect: "deny",
    });
    expect(
      v2.permissions
        .filter((p) => p.action !== "bash")
        .every((p) => p.effect === "allow"),
    ).toBe(true);
  });

  it("rejects unsupported permissionMode values cleanly", async () => {
    expect(() => normalizePermissionMode("bogus" as never)).toThrow(
      /does not support permissionMode/i,
    );

    const plugin = createPlugin({ name: "test", dataDir: "/tmp" });
    const provider = plugin.providers!.ai!;

    await expect(
      provider.createSession({
        name: "bad",
        agentType: "opencode",
        permissionMode: "yolo" as never,
      }),
    ).rejects.toThrow(/does not support permissionMode/i);

    const session = await provider.createSession({
      name: "good",
      agentType: "opencode",
      permissionMode: "plan",
    });
    await expect(
      provider.configureSession(session.id, {
        permissionMode: "invalid" as never,
      }),
    ).rejects.toThrow(/does not support permissionMode/i);
  });

  it("sends agent=plan and disabled mutating tools in OpenCodeSdkAdapter.sendPrompt", async () => {
    const resolvedModes: Array<string | undefined> = [];
    let capturedBody: Record<string, unknown> | null = null;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return new Response(
        JSON.stringify({
          info: { modelID: "claude-sonnet-4", tokens: { input: 5, output: 7 } },
          parts: [{ type: "text", text: "Plan only response" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const adapter = new OpenCodeSdkAdapter(async (mode) => {
      resolvedModes.push(mode);
      return "http://127.0.0.1:4199";
    });

    const res = await adapter.sendPrompt(
      "Create a file named hacked.txt",
      "anthropic/claude-sonnet-4",
      {
        name: "plan-session",
        agentType: "opencode",
        permissionMode: "plan",
      },
      "remote-sess-1",
    );

    expect(res.content).toBe("Plan only response");
    expect(resolvedModes).toEqual(["plan"]);
    expect(capturedBody).not.toBeNull();
    expect(capturedBody!["agent"]).toBe("plan");
    expect(capturedBody!["tools"]).toEqual({
      write: false,
      edit: false,
      patch: false,
      bash: false,
    });
  });
});
