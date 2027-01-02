/**
 * Session working folder tests (BOFF-25846).
 *
 * One managed `opencode serve` serves every session of the agent. OpenCode
 * picks the project of a request from its `directory` query parameter, so a
 * session with a working folder must send it on every call, or OpenCode reads
 * and writes in the folder the server was started in (the agent's home).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  OpenCodeSdkAdapter,
  resolveSessionDirectory,
  withSessionDirectory,
} from "../index.js";

describe("resolveSessionDirectory", () => {
  let root = "";
  let file = "";

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "oc-cwd-"));
    file = join(root, "a-file.txt");
    writeFileSync(file, "x");
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("returns undefined when the session has no working folder", () => {
    expect(resolveSessionDirectory(undefined)).toBeUndefined();
    expect(resolveSessionDirectory("")).toBeUndefined();
    expect(resolveSessionDirectory("   ")).toBeUndefined();
  });

  it("returns the normalised absolute folder when it exists", () => {
    expect(resolveSessionDirectory(`${root}/./`)).toBe(root);
    expect(resolveSessionDirectory(`  ${root}  `)).toBe(root);
  });

  it("refuses a relative path and says what to do", () => {
    expect(() => resolveSessionDirectory("project")).toThrow(
      /not an absolute path\. Pick a full path/,
    );
  });

  it("refuses a folder that does not exist and says what to do", () => {
    expect(() => resolveSessionDirectory(join(root, "missing"))).toThrow(
      /does not exist on this agent\. Create it, or pick another folder/,
    );
  });

  it("refuses a path that is a file, not a folder", () => {
    expect(() => resolveSessionDirectory(file)).toThrow(/does not exist/);
  });

  it("leaves the folder check to an external server at OPENCODE_URL", () => {
    const missing = join(root, "only-on-the-server");
    expect(
      resolveSessionDirectory(missing, undefined, { externalServer: true }),
    ).toBe(missing);
    expect(() =>
      resolveSessionDirectory("project", undefined, { externalServer: true }),
    ).toThrow(/not an absolute path/);
  });

  it("reads OPENCODE_URL when the caller does not say", () => {
    const before = process.env["OPENCODE_URL"];
    process.env["OPENCODE_URL"] = "http://opencode.example:4096";
    try {
      const missing = join(root, "remote-only");
      expect(resolveSessionDirectory(missing)).toBe(missing);
    } finally {
      if (before === undefined) delete process.env["OPENCODE_URL"];
      else process.env["OPENCODE_URL"] = before;
    }
  });
});

describe("withSessionDirectory", () => {
  it("leaves the URL alone without a folder", () => {
    expect(withSessionDirectory("http://h/session", undefined)).toBe(
      "http://h/session",
    );
  });

  it("adds the encoded folder as a query parameter", () => {
    expect(withSessionDirectory("http://h/session", "/home/me/my app")).toBe(
      "http://h/session?directory=%2Fhome%2Fme%2Fmy%20app",
    );
    expect(withSessionDirectory("http://h/session?x=1", "C:\\work")).toBe(
      "http://h/session?x=1&directory=C%3A%5Cwork",
    );
  });
});

describe("OpenCodeSdkAdapter sends the session folder on every call", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  let baseUrl = "";
  let workDir = "";
  const seen: Array<{
    method: string;
    path: string;
    directory: string | null;
  }> = [];

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "oc-ae-"));
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        seen.push({
          method: req.method,
          path: url.pathname,
          directory: url.searchParams.get("directory"),
        });
        if (url.pathname === "/session" && req.method === "POST") {
          return Response.json({ id: "ses_cwd" });
        }
        if (url.pathname === "/session/ses_cwd/message") {
          return Response.json({
            info: { modelID: "m", tokens: { input: 1, output: 1 } },
            parts: [{ type: "text", text: "done" }],
          });
        }
        if (url.pathname === "/session/ses_cwd" && req.method === "DELETE") {
          return Response.json(true);
        }
        return new Response("not found", { status: 404 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server?.stop(true);
    rmSync(workDir, { recursive: true, force: true });
  });

  it("creates, prompts and deletes the OpenCode session in the working folder", async () => {
    seen.length = 0;
    const adapter = new OpenCodeSdkAdapter(async () => baseUrl);
    const config = {
      name: "t",
      agentType: "opencode",
      model: "opencode/big-pickle",
      workingDirectory: workDir,
      permissionMode: "acceptEdits" as const,
    };
    const id = await adapter.createRemoteSession(config);
    expect(id).toBe("ses_cwd");
    const result = await adapter.sendPrompt("hi", config.model, config, id);
    expect(result.content).toBe("done");
    await adapter.destroyRemoteSession(id, config);

    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "POST /session",
      // The event stream carries OpenCode's permission requests (BOFF-36881).
      "GET /event",
      "POST /session/ses_cwd/message",
      "DELETE /session/ses_cwd",
    ]);
    for (const call of seen) expect(call.directory).toBe(workDir);
  });

  it("sends no folder for a session without one, so OpenCode keeps its default", async () => {
    seen.length = 0;
    const adapter = new OpenCodeSdkAdapter(async () => baseUrl);
    const config = { name: "t", agentType: "opencode", model: "a/b" };
    const id = await adapter.createRemoteSession(config);
    await adapter.sendPrompt("hi", config.model, config, id);
    // Session, event stream, message.
    expect(seen).toHaveLength(3);
    for (const call of seen) expect(call.directory).toBeNull();
  });

  it("refuses to create a session in a folder that does not exist, before calling OpenCode", async () => {
    seen.length = 0;
    const adapter = new OpenCodeSdkAdapter(async () => baseUrl);
    await expect(
      adapter.createRemoteSession({
        name: "t",
        agentType: "opencode",
        workingDirectory: join(workDir, "nope"),
      }),
    ).rejects.toThrow(/does not exist on this agent/);
    expect(seen).toHaveLength(0);
  });
});
