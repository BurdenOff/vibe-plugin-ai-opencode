import { describe, expect, it } from "bun:test";
import {
  buildPermissionEnv,
  createPrereqsRoutes,
  opencodeCliMajor,
  opencodeReadiness,
  reportedModel,
} from "../index.js";
import type { VendorCliEnv } from "../vendor-cli.js";

function host(version: string | null, bin = "/usr/bin/opencode"): VendorCliEnv {
  return {
    platform: "linux",
    env: { PATH: "/usr/bin" },
    home: "/home/u",
    execPath: "/usr/bin/bun",
    exists: (p) => version !== null && p === bin,
    run: () => ({ exitCode: 0, stdout: `${version ?? ""}\n`, stderr: "" }),
  };
}

describe("OpenCode config per CLI major version (BOFF-33913)", () => {
  for (const mode of ["plan", "acceptEdits", "fullAuto"] as const) {
    it(`omits v2 permissions for OpenCode 1.x (${mode})`, () => {
      const env = buildPermissionEnv(mode, 1);
      const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}") as Record<
        string,
        unknown
      >;
      expect(JSON.stringify(cfg)).not.toContain('"permissions"');
      expect(cfg.permission).toBeDefined();
    });

    it(`keeps both schemas for 2.x and unknown versions (${mode})`, () => {
      for (const major of [2, null]) {
        const cfg = JSON.parse(
          buildPermissionEnv(mode, major).OPENCODE_CONFIG_CONTENT ?? "{}",
        ) as Record<string, unknown>;
        expect(cfg.permissions).toBeDefined();
        expect(cfg.permission).toBeDefined();
      }
    });
  }

  it("plan mode still denies edits and shell on 1.x, including the plan agent", () => {
    const cfg = JSON.parse(
      buildPermissionEnv("plan", 1).OPENCODE_CONFIG_CONTENT ?? "{}",
    ) as {
      permission: Record<string, string>;
      agent: { plan: { permission: Record<string, string> } };
    };
    expect(cfg.permission.bash).toBe("deny");
    expect(cfg.agent.plan.permission.edit).toBe("deny");
  });

  it("reads the CLI major version", async () => {
    expect(await opencodeCliMajor(host("1.19.6"))).toBe(1);
    // OpenCode 2 is not run by the provider (BOFF-36871): no major to use.
    expect(await opencodeCliMajor(host("opencode v2.3.2"))).toBeNull();
    expect(await opencodeCliMajor(host(null))).toBeNull();
    expect(await opencodeCliMajor(host("garbage"))).toBeNull();
  });
});

describe("OpenCode readiness, default model and installer", () => {
  it("reports installed CLIs as ready and missing ones with the next step", async () => {
    expect(await opencodeReadiness(host("1.19.6"))).toMatchObject({
      installed: true,
      ready: true,
      version: "1.19.6",
    });
    const missing = await opencodeReadiness(host(null));
    expect(missing.ready).toBe(false);
    expect(missing.nextStep).toContain("vibe ai install opencode");
    expect(missing.nextStep).toContain("opencode-ai@1");
  });

  it("tells an installed CLI that fails apart from a missing one", async () => {
    const broken = await opencodeReadiness({
      ...host("1.19.6"),
      run: () => ({ exitCode: 1, stdout: "", stderr: "boom" }),
    });
    expect(broken).toMatchObject({ installed: true, ready: false });
    expect(broken.message).toBe(
      "OpenCode CLI is installed at /usr/bin/opencode but `opencode --version` failed.",
    );
    expect(broken.nextStep).toContain("vibe ai install opencode");
    expect((await opencodeReadiness(host(null))).installed).toBe(false);
  });

  it("shows an OpenCode 2 install as not ready, with the 1.x install step", async () => {
    const v2 = await opencodeReadiness(host("2.0.1"));
    expect(v2).toMatchObject({ installed: true, ready: false });
    expect(v2.message).toContain("works with OpenCode 1.x");
    expect(v2.nextStep).toContain("vibe ai install opencode");
    expect(v2.nextStep).toContain("stays as it is");
  });

  it("reports the model OpenCode used when none was chosen", () => {
    expect(reportedModel("openai/gpt-5.5", { model: "x" })).toBe(
      "openai/gpt-5.5",
    );
    expect(reportedModel("", { model: "opencode/big-pickle" })).toBe(
      "opencode/big-pickle",
    );
    expect(reportedModel("", undefined)).toBe("opencode-default");
  });

  it("installs opencode-ai and explains failures", async () => {
    let installed = false;
    const ok = createPrereqsRoutes(
      () => {
        installed = true;
        return { ok: true, message: "bun add -g opencode-ai", manual: "" };
      },
      () => (installed ? "1.19.6" : null),
    );
    const status = await ok.handle(
      new Request("http://localhost/prereqs/status"),
    );
    expect(((await status.json()) as { satisfied: boolean }).satisfied).toBe(
      false,
    );
    const res = await ok.handle(
      new Request("http://localhost/prereqs/install", { method: "POST" }),
    );
    expect(await res.json()).toMatchObject({
      ok: true,
      installed: ["opencode"],
    });
    const again = await ok.handle(
      new Request("http://localhost/prereqs/install", { method: "POST" }),
    );
    expect(await again.json()).toMatchObject({ ok: true });

    const notOnPath = createPrereqsRoutes(
      () => ({ ok: true, message: "npm install -g opencode-ai", manual: "" }),
      () => null,
    );
    const body = (await (
      await notOnPath.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { ok: boolean; errors: Array<{ message: string }> };
    expect(body.ok).toBe(false);
    expect(body.errors[0]?.message).toContain("still does not run");

    const failing = createPrereqsRoutes(
      () => ({ ok: false, message: "Neither bun nor npm", manual: "" }),
      () => null,
    );
    const fb = (await (
      await failing.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { errors: Array<{ message: string }> };
    expect(fb.errors[0]?.message).toContain("Neither bun nor npm");
    expect(fb.errors[0]?.message).toContain("opencode-ai@1");
  });
});

describe("OpenCode message errors", () => {
  it("turns info.error into an actionable message", async () => {
    const { messageError } = await import("../index.js");
    expect(messageError({ parts: [] })).toBeNull();
    expect(
      messageError({
        info: { error: { name: "APIError", data: { message: "key expired" } } },
      }),
    ).toContain("key expired");
    expect(
      messageError({ info: { error: { name: "ProviderAuthError" } } }),
    ).toContain("ProviderAuthError");
    expect(messageError({ info: { error: {} } })).toContain("unknown error");
  });
});
