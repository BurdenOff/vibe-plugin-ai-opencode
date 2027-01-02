/**
 * OpenCode's permission requests are answered (BOFF-36881).
 *
 * In Accept edits OpenCode asks before every shell command. Nothing answered
 * the request, so the turn hung for five minutes and ended with only "The
 * operation timed out.". The relay answers each request with the person's
 * decision (through the workspace's command approvals) or with a refusal and
 * a note in the reply; a turn never waits without an end.
 */
import { afterEach, describe, expect, it } from "bun:test";

import { OpenCodeSdkAdapter } from "../index.js";
import {
  PermissionRelay,
  parsePermissionAsk,
  refusalNote,
  withRefusalNotes,
  type PermissionAsk,
  type PermissionDecision,
} from "../permission-relay.js";
import {
  WorkspaceApprovals,
  type ApprovalHost,
} from "../workspace-approvals.js";

const SESSION = "ses_perm";
const enc = new TextEncoder();

function sse(event: Record<string, unknown>): Uint8Array {
  return enc.encode(`data: ${JSON.stringify(event)}\n\n`);
}

function askedV1(id: string, session = SESSION, command = "ls -la") {
  return {
    type: "permission.asked",
    properties: {
      id,
      sessionID: session,
      permission: "bash",
      patterns: [command],
      metadata: { command },
      always: ["ls *"],
      tool: { messageID: "m2", callID: "c1" },
    },
  };
}

const bashAsk: PermissionAsk = {
  id: "per_1",
  sessionId: SESSION,
  permission: "bash",
  patterns: ["ls -la"],
  command: "ls -la",
  api: "v1",
};

describe("parsePermissionAsk", () => {
  it("reads an OpenCode 1.x request", () => {
    expect(parsePermissionAsk(askedV1("per_1"))).toEqual(bashAsk);
  });

  it("reads an OpenCode 2 request", () => {
    expect(
      parsePermissionAsk({
        type: "permission.v2.asked",
        properties: {
          id: "per_2",
          sessionID: SESSION,
          action: "external_directory",
          resources: ["/etc/*"],
        },
      }),
    ).toEqual({
      id: "per_2",
      sessionId: SESSION,
      permission: "external_directory",
      patterns: ["/etc/*"],
      api: "v2",
    });
  });

  it("ignores other events and incomplete requests", () => {
    expect(parsePermissionAsk({ type: "message.updated" })).toBeNull();
    expect(
      parsePermissionAsk({
        type: "permission.asked",
        properties: { id: "per_3", sessionID: SESSION },
      }),
    ).toBeNull();
    expect(
      parsePermissionAsk({ type: "permission.asked", properties: [] }),
    ).toBeNull();
  });
});

describe("PermissionRelay", () => {
  it("answers each request of the turn's sessions exactly once", async () => {
    const replies: Array<[string, PermissionDecision]> = [];
    const relay = new PermissionRelay(
      SESSION,
      async () => ({ reply: "once" }),
      async (ask, decision) => {
        replies.push([ask.id, decision]);
      },
    );
    relay.handle(askedV1("per_1"));
    relay.handle(askedV1("per_1"));
    // A request of another OpenCode session is not this turn's.
    relay.handle(askedV1("per_x", "ses_other"));
    await relay.settled();
    expect(replies).toEqual([["per_1", { reply: "once" }]]);
  });

  it("answers the requests of subagents the turn started", async () => {
    const seen: string[] = [];
    const relay = new PermissionRelay(
      SESSION,
      async () => ({ reply: "reject" }),
      async (ask) => {
        seen.push(ask.sessionId);
      },
    );
    relay.handle({
      type: "session.created",
      properties: { info: { id: "ses_child", parentID: SESSION } },
    });
    relay.handle(askedV1("per_c", "ses_child"));
    await relay.settled();
    expect(seen).toEqual(["ses_child"]);
  });

  it("refuses with a note when the decider fails", async () => {
    const replies: PermissionDecision[] = [];
    const logs: string[] = [];
    const relay = new PermissionRelay(
      SESSION,
      async () => {
        throw new Error("boom");
      },
      async (_ask, decision) => {
        replies.push(decision);
      },
      () => {},
      (message) => logs.push(message),
    );
    relay.handle(askedV1("per_1"));
    await relay.settled();
    expect(replies[0]?.reply).toBe("reject");
    expect(relay.refusalNotes).toHaveLength(1);
    expect(relay.refusalNotes[0]).toContain("`ls -la`");
    expect(logs[0]).toContain("boom");
  });

  it("stops deciding a request that OpenCode settled by itself", async () => {
    // A refusal of one request makes OpenCode reject the session's other
    // open requests; the turn must not wait for the person on those.
    const replies: string[] = [];
    const relay = new PermissionRelay(
      SESSION,
      (ask, settledElsewhere) =>
        ask.id === "per_1"
          ? Promise.resolve({ reply: "reject" as const })
          : new Promise<PermissionDecision>((resolve) => {
              settledElsewhere.addEventListener("abort", () =>
                resolve({ reply: "reject", note: "nobody answered" }),
              );
            }),
      async (ask) => {
        replies.push(ask.id);
      },
    );
    relay.handle(askedV1("per_1"));
    relay.handle(askedV1("per_2"));
    expect(relay.waiting).toBe(true);
    relay.handle({
      type: "permission.replied",
      properties: { sessionID: SESSION, requestID: "per_2", reply: "reject" },
    });
    await relay.settled();
    expect(relay.waiting).toBe(false);
    // Only the request still open at OpenCode is answered, and no note says
    // that the person was not asked.
    expect(replies).toEqual(["per_1"]);
    expect(relay.refusalNotes).toEqual([]);
  });

  it("stops deciding an OpenCode 2 request settled by itself", async () => {
    const answered: string[] = [];
    const relay = new PermissionRelay(
      SESSION,
      (_ask, settledElsewhere) =>
        new Promise<PermissionDecision>((resolve) => {
          settledElsewhere.addEventListener("abort", () =>
            resolve({ reply: "reject" }),
          );
        }),
      async (ask) => {
        answered.push(ask.id);
      },
    );
    relay.handle({
      type: "permission.v2.asked",
      properties: { id: "per_v2", sessionID: SESSION, action: "bash" },
    });
    relay.handle({
      type: "permission.v2.replied",
      properties: { sessionID: SESSION, requestID: "per_v2", reply: "always" },
    });
    await relay.settled();
    expect(relay.waiting).toBe(false);
    expect(answered).toEqual([]);
    expect(relay.refusalNotes).toEqual([]);
  });

  it("reports waiting while a decision is open and keeps one note per refusal", async () => {
    let release: (d: PermissionDecision) => void = () => {};
    const relay = new PermissionRelay(
      SESSION,
      () =>
        new Promise<PermissionDecision>((resolve) => {
          release = resolve;
        }),
      async () => {
        throw new Error("server gone");
      },
    );
    relay.handle(askedV1("per_1"));
    expect(relay.waiting).toBe(true);
    release({ reply: "reject", note: "n1" });
    await relay.settled();
    expect(relay.waiting).toBe(false);
    expect(relay.refusalNotes).toEqual(["n1"]);
  });

  it("counts every event of its sessions as activity", () => {
    let activity = 0;
    const relay = new PermissionRelay(
      SESSION,
      async () => ({ reply: "once" }),
      async () => {},
      () => activity++,
    );
    relay.handle({
      type: "message.part.delta",
      properties: { sessionID: SESSION, delta: "x" },
    });
    relay.handle({
      type: "message.part.delta",
      properties: { sessionID: "ses_other", delta: "x" },
    });
    expect(activity).toBe(1);
  });
});

describe("refusal notes", () => {
  it("name the command and the next step", () => {
    const note = refusalNote(bashAsk, "nobody answered");
    expect(note).toContain("`ls -la`");
    expect(note).toContain("Full Auto");
    expect(
      refusalNote(
        { ...bashAsk, permission: "webfetch", command: undefined },
        "x",
      ),
    ).toContain("use webfetch");
  });

  it("go to the end of the reply as a quote", () => {
    expect(withRefusalNotes("Done.", [])).toBe("Done.");
    expect(withRefusalNotes("Done.", ["a", "b"])).toBe("Done.\n\n> a\n>\n> b");
    expect(withRefusalNotes("", ["a"])).toBe("> a");
  });
});

// ── WorkspaceApprovals ─────────────────────────────────────────────────

interface Call {
  query: string;
  variables?: Record<string, unknown>;
}

function host(
  answer: (call: Call) => {
    data?: unknown;
    errors?: Array<{ message: string }>;
  },
  calls: Call[] = [],
): ApprovalHost {
  return {
    isGatewayConfigured: () => true,
    getAgentRecordId: async () => "agent-1",
    async workspaceQuery<T>(
      query: string,
      variables?: Record<string, unknown>,
    ) {
      const call = { query, ...(variables ? { variables } : {}) };
      calls.push(call);
      return answer(call) as { data?: T; errors?: Array<{ message: string }> };
    },
  };
}

const noSleep = async () => {};
const future = () => new Date(Date.now() + 60_000).toISOString();

describe("WorkspaceApprovals", () => {
  it("files the request for the AI session and returns an approval once", async () => {
    const calls: Call[] = [];
    let reads = 0;
    const approvals = new WorkspaceApprovals(
      () =>
        host((call) => {
          if (call.query.includes("requestCommandApproval")) {
            return {
              data: {
                requestCommandApproval: {
                  id: "ap1",
                  status: "PENDING",
                  expiresAt: future(),
                },
              },
            };
          }
          reads++;
          return {
            data: {
              commandApproval: {
                id: "ap1",
                status: reads < 2 ? "PENDING" : "APPROVED",
                decisionScope: "ONCE",
              },
            },
          };
        }, calls),
      { sleep: noSleep },
    );
    const decision = await approvals.decide(bashAsk, {
      sessionId: "vc-session",
      workingDirectory: "/w",
    });
    expect(decision).toEqual({ reply: "once" });
    const input = calls[0]?.variables?.["input"] as Record<string, unknown>;
    expect(input["sessionId"]).toBe("vc-session");
    expect(input["agentId"]).toBe("agent-1");
    expect(input["provider"]).toBe("opencode");
    expect(input["toolName"]).toBe("bash");
    expect(input["command"]).toBe("ls -la");
    expect(input["workingDirectory"]).toBe("/w");
    expect(reads).toBe(2);
  });

  it("keeps an approval for the session to the same command in the same session", async () => {
    // OpenCode's own "always" allows a whole command family (`ls *`) for
    // every session of the folder on the server, more than the card says.
    const calls: Call[] = [];
    const approvals = new WorkspaceApprovals(
      () =>
        host(
          () => ({
            data: {
              requestCommandApproval: {
                id: `ap${calls.length}`,
                status: "APPROVED",
                decisionScope: "SESSION",
              },
            },
          }),
          calls,
        ),
      { sleep: noSleep },
    );
    const filed = () =>
      calls.filter((c) => c.query.includes("requestCommandApproval")).length;
    expect(await approvals.decide(bashAsk, { sessionId: "s" })).toEqual({
      reply: "once",
    });
    expect(filed()).toBe(1);
    // The same command again in the same session: allowed without asking.
    expect(
      await approvals.decide({ ...bashAsk, id: "per_2" }, { sessionId: "s" }),
    ).toEqual({ reply: "once" });
    expect(filed()).toBe(1);
    // Another command of the same family is asked for again.
    const otherAsk: PermissionAsk = {
      ...bashAsk,
      id: "per_3",
      patterns: ["ls -la /etc"],
      command: "ls -la /etc",
    };
    await approvals.decide(otherAsk, { sessionId: "s" });
    expect(filed()).toBe(2);
    // Another session is asked for the same command.
    await approvals.decide({ ...bashAsk, id: "per_4" }, { sessionId: "t" });
    expect(filed()).toBe(3);
    // A session that ended forgets what was allowed in it.
    approvals.forgetSession("s");
    await approvals.decide({ ...bashAsk, id: "per_5" }, { sessionId: "s" });
    expect(filed()).toBe(4);
  });

  it("never answers OpenCode with always", async () => {
    const approvals = new WorkspaceApprovals(
      () =>
        host(() => ({
          data: {
            requestCommandApproval: {
              id: "ap1",
              status: "APPROVED",
              decisionScope: "SESSION",
            },
          },
        })),
      { sleep: noSleep },
    );
    const decision = await approvals.decide(bashAsk, { sessionId: "s" });
    expect(decision.reply).not.toBe("always");
  });

  it("asks the service for the decision with the request, for approvals settled at once", async () => {
    const calls: Call[] = [];
    const approvals = new WorkspaceApprovals(
      () => host(() => ({ errors: [{ message: "x" }] }), calls),
      { sleep: noSleep },
    );
    await approvals.decide(bashAsk, { sessionId: "s" });
    expect(calls[0]?.query).toContain("decisionScope");
    expect(calls[0]?.query).toContain("decisionReason");
  });

  it("passes the person's reason for a denial to the model", async () => {
    const approvals = new WorkspaceApprovals(
      () =>
        host((call) =>
          call.query.includes("requestCommandApproval")
            ? {
                data: {
                  requestCommandApproval: {
                    id: "ap1",
                    status: "PENDING",
                    expiresAt: future(),
                  },
                },
              }
            : {
                data: {
                  commandApproval: {
                    id: "ap1",
                    status: "DENIED",
                    decisionReason: "use git status",
                  },
                },
              },
        ),
      { sleep: noSleep },
    );
    const decision = await approvals.decide(bashAsk, { sessionId: "s" });
    expect(decision.reply).toBe("reject");
    expect(decision.message).toContain("use git status");
    expect(decision.note).toBeUndefined();
  });

  it("refuses at once with a note when the agent is not connected", async () => {
    for (const h of [
      null,
      { isGatewayConfigured: () => false } as ApprovalHost,
      {} as ApprovalHost,
    ]) {
      const approvals = new WorkspaceApprovals(() => h);
      const decision = await approvals.decide(bashAsk, { sessionId: "s" });
      expect(decision.reply).toBe("reject");
      expect(decision.note).toContain("not connected");
    }
  });

  it("refuses with a note when the workspace does not take the request", async () => {
    const logs: string[] = [];
    const refused = new WorkspaceApprovals(
      () => host(() => ({ errors: [{ message: "Session not found" }] })),
      { log: (m) => logs.push(m) },
    );
    const decision = await refused.decide(bashAsk, { sessionId: "s" });
    expect(decision.reply).toBe("reject");
    expect(decision.note).toContain("could not be asked");
    expect(logs[0]).toContain("Session not found");

    const failing = new WorkspaceApprovals(() => ({
      isGatewayConfigured: () => true,
      getAgentRecordId: async () => {
        throw new Error("no record");
      },
      async workspaceQuery() {
        throw new Error("network down");
      },
    }));
    expect((await failing.decide(bashAsk, { sessionId: "s" })).reply).toBe(
      "reject",
    );
  });

  it("refuses with a note when nobody answers in time, also across failed reads", async () => {
    let now = Date.now();
    const realNow = Date.now;
    Date.now = () => now;
    try {
      let reads = 0;
      const approvals = new WorkspaceApprovals(
        () =>
          host((call) => {
            if (call.query.includes("requestCommandApproval")) {
              return {
                data: {
                  requestCommandApproval: {
                    id: "ap1",
                    status: "PENDING",
                    expiresAt: new Date(now + 5_000).toISOString(),
                  },
                },
              };
            }
            reads++;
            if (reads === 1) throw new Error("flaky");
            return {
              data: { commandApproval: { id: "ap1", status: "PENDING" } },
            };
          }),
        {
          timeoutMs: 5_000,
          sleep: async (ms) => {
            now += ms;
          },
        },
      );
      const decision = await approvals.decide(bashAsk, { sessionId: "s" });
      expect(decision.reply).toBe("reject");
      expect(decision.note).toContain("nobody answered");
      expect(reads).toBeGreaterThan(1);
    } finally {
      Date.now = realNow;
    }
  });

  it("settles a timed-out or cancelled approval as a refusal", async () => {
    for (const status of ["TIMED_OUT", "CANCELLED"]) {
      const approvals = new WorkspaceApprovals(
        () =>
          host(() => ({
            data: { requestCommandApproval: { id: "ap1", status } },
          })),
        { sleep: noSleep },
      );
      expect((await approvals.decide(bashAsk, { sessionId: "s" })).reply).toBe(
        "reject",
      );
    }
  });

  it("stops waiting when the request is cancelled", async () => {
    const controller = new AbortController();
    const approvals = new WorkspaceApprovals(
      () =>
        host(() => ({
          data: {
            requestCommandApproval: {
              id: "ap1",
              status: "PENDING",
              expiresAt: future(),
            },
            commandApproval: { id: "ap1", status: "PENDING" },
          },
        })),
      {
        sleep: async () => {
          controller.abort();
        },
      },
    );
    const decision = await approvals.decide(bashAsk, {
      sessionId: "s",
      signal: controller.signal,
    });
    expect(decision).toEqual({
      reply: "reject",
      message: "The request was cancelled.",
    });
  });
});

describe("WorkspaceApprovals with a workspace that does not answer", () => {
  const never = <T>() => new Promise<T>(() => {});

  it("refuses when the approval request never answers", async () => {
    const logs: string[] = [];
    const approvals = new WorkspaceApprovals(
      () => ({
        isGatewayConfigured: () => true,
        getAgentRecordId: () => never<string | null>(),
        workspaceQuery: () => never(),
      }),
      { rpcTimeoutMs: 30, log: (m) => logs.push(m) },
    );
    const started = Date.now();
    const decision = await approvals.decide(bashAsk, { sessionId: "s" });
    expect(decision.reply).toBe("reject");
    expect(decision.note).toContain("could not be asked");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(logs[0]).toContain("no answer within");
  });

  it("refuses at the approval's deadline when the reads never answer", async () => {
    const hanging = new WorkspaceApprovals(
      () => ({
        isGatewayConfigured: () => true,
        async workspaceQuery<T>(query: string) {
          if (query.includes("requestCommandApproval")) {
            return {
              data: {
                requestCommandApproval: {
                  id: "ap1",
                  status: "PENDING",
                  // 50 ms left, including the service's settle grace.
                  expiresAt: new Date(Date.now() - 9_950).toISOString(),
                },
              } as T,
            };
          }
          return never();
        },
      }),
      { sleep: noSleep, rpcTimeoutMs: 60_000 },
    );
    const started = Date.now();
    const decision = await hanging.decide(bashAsk, { sessionId: "s" });
    expect(decision.reply).toBe("reject");
    expect(decision.note).toContain("nobody answered");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("stops waiting for a hanging request when the reply is cancelled", async () => {
    const controller = new AbortController();
    const approvals = new WorkspaceApprovals(
      () => ({
        isGatewayConfigured: () => true,
        workspaceQuery: () => never(),
      }),
      { rpcTimeoutMs: 60_000 },
    );
    setTimeout(() => controller.abort(), 20);
    const decision = await approvals.decide(bashAsk, {
      sessionId: "s",
      signal: controller.signal,
    });
    expect(decision).toEqual({
      reply: "reject",
      message: "The request was cancelled.",
    });
  });
});

// ── The adapter with a fake OpenCode server ────────────────────────────

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

interface FakeServer {
  url: string;
  /** Bodies of the permission answers, by route. */
  replies: Array<{ path: string; body: Record<string, unknown> }>;
  aborts: number;
}

/**
 * A server whose run asks for a shell command and then waits until the
 * request is answered, like OpenCode 1.x with `bash: "ask"`. With `silent`
 * it never asks and never answers (a run that went quiet).
 */
function fakeServer(
  opts: {
    silent?: boolean;
    replyDelayMs?: number;
    failAfterAsk?: boolean;
  } = {},
): FakeServer {
  let subscriber: ReadableStreamDefaultController<Uint8Array> | null = null;
  let answered: (reply: string) => void = () => {};
  const answer = new Promise<string>((resolve) => {
    answered = resolve;
  });
  let aborted: () => void = () => {};
  const abort = new Promise<void>((resolve) => {
    aborted = resolve;
  });
  const state: FakeServer = { url: "", replies: [], aborts: 0 };
  const server = Bun.serve({
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/event") {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            subscriber = controller;
            controller.enqueue(
              sse({ type: "server.connected", properties: {} }),
            );
          },
          cancel() {
            subscriber = null;
          },
        });
        return new Response(body, {
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (url.pathname.startsWith("/permission/")) {
        const body = (await req.json()) as Record<string, unknown>;
        state.replies.push({ path: url.pathname, body });
        answered(String(body["reply"]));
        if (opts.replyDelayMs) await Bun.sleep(opts.replyDelayMs);
        return Response.json(true);
      }
      if (url.pathname === `/session/${SESSION}/abort`) {
        state.aborts++;
        aborted();
        return Response.json(true);
      }
      if (url.pathname === `/session/${SESSION}/message`) {
        if (opts.silent) {
          await abort;
          return Response.json({
            info: { id: "m2", error: { name: "MessageAbortedError" } },
            parts: [],
          });
        }
        await Bun.sleep(20);
        subscriber?.enqueue(sse(askedV1("per_1")));
        if (opts.failAfterAsk) {
          // The message request fails while the approval is still open.
          await Bun.sleep(50);
          return new Response("server error", { status: 500 });
        }
        const reply = await answer;
        return Response.json({
          info: { id: "m2" },
          parts: [
            {
              type: "text",
              text:
                reply === "reject"
                  ? "I could not run ls -la."
                  : "The folder has 3 files.",
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  state.url = `http://127.0.0.1:${server.port}`;
  stops.push(() => server.stop(true));
  return state;
}

const config = {
  name: "t",
  agentType: "opencode",
  permissionMode: "acceptEdits" as const,
};

describe("a turn with a permission request (BOFF-36881)", () => {
  it("runs the command once the person approves it", async () => {
    const server = fakeServer();
    const asked: Array<[PermissionAsk, string]> = [];
    const adapter = new OpenCodeSdkAdapter(
      async () => server.url,
      undefined,
      undefined,
      {
        decidePermission: async (ask, context) => {
          asked.push([ask, context.sessionId]);
          return { reply: "once" };
        },
      },
    );
    const result = await adapter.sendPrompt(
      "list the folder",
      "opencode/big-pickle",
      config,
      SESSION,
      { approvalSessionId: "vc-1" },
    );
    expect(result.content).toBe("The folder has 3 files.");
    expect(asked[0]?.[0].command).toBe("ls -la");
    expect(asked[0]?.[1]).toBe("vc-1");
    expect(server.replies).toEqual([
      { path: "/permission/per_1/reply", body: { reply: "once" } },
    ]);
  });

  it("refuses at once with a note in the reply when nobody can be asked", async () => {
    const server = fakeServer();
    const adapter = new OpenCodeSdkAdapter(async () => server.url);
    const chunks: string[] = [];
    const result = await adapter.streamPrompt(
      "list the folder",
      "opencode/big-pickle",
      config,
      (chunk) => {
        if (chunk.type === "text") chunks.push(chunk.content);
      },
      SESSION,
    );
    expect(server.replies[0]?.body["reply"]).toBe("reject");
    expect(String(server.replies[0]?.body["message"])).toContain("not run");
    expect(result.content).toStartWith("I could not run ls -la.");
    expect(result.content).toContain(
      "OpenCode wanted to run `ls -la` and was not allowed",
    );
    // The streamed pieces add up to the saved reply, note included.
    expect(chunks.join("")).toBe(result.content);
  });

  it("stops a turn from which OpenCode sends nothing, with a message", async () => {
    const server = fakeServer({ silent: true });
    const adapter = new OpenCodeSdkAdapter(
      async () => server.url,
      undefined,
      undefined,
      {
        inactivityLimitMs: 300,
      },
    );
    await expect(
      adapter.sendPrompt("hi", "opencode/big-pickle", config, SESSION),
    ).rejects.toThrow("OpenCode sent nothing for 1 minute");
    expect(server.aborts).toBe(1);
  });

  it("lets no open approval start a command after the turn failed", async () => {
    const server = fakeServer({ failAfterAsk: true });
    let decisionSignal: AbortSignal | undefined;
    const adapter = new OpenCodeSdkAdapter(
      async () => server.url,
      undefined,
      undefined,
      {
        decidePermission: (_ask, context) => {
          decisionSignal = context.signal;
          // The person approves only after the turn has already failed.
          return new Promise((resolve) => {
            const timer = setTimeout(() => resolve({ reply: "once" }), 400);
            context.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve({
                reply: "reject",
                message: "The request was cancelled.",
              });
            });
          });
        },
      },
    );
    await expect(
      adapter.sendPrompt("list", "opencode/big-pickle", config, SESSION, {
        approvalSessionId: "vc-1",
      }),
    ).rejects.toThrow();
    expect(decisionSignal?.aborted).toBe(true);
    expect(server.aborts).toBe(1);
    await Bun.sleep(600);
    expect(server.replies.some((r) => r.body["reply"] === "once")).toBe(false);
  });

  it("rejects as cancelled when the cancel comes while an answer is still being sent", async () => {
    const server = fakeServer({ replyDelayMs: 300 });
    const controller = new AbortController();
    const adapter = new OpenCodeSdkAdapter(
      async () => server.url,
      undefined,
      undefined,
      {
        decidePermission: async () => {
          // Cancel once the answer is on its way and the run has finished.
          setTimeout(() => controller.abort(), 100);
          return { reply: "once" };
        },
      },
    );
    await expect(
      adapter.sendPrompt("list", "opencode/big-pickle", config, SESSION, {
        signal: controller.signal,
        approvalSessionId: "vc-1",
      }),
    ).rejects.toThrow("Request cancelled");
  });
});
