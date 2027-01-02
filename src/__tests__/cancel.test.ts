/**
 * Cancel stops an OpenCode reply (BOFF-36870).
 *
 * Seen in production with 2027.101.1: after "Request cancelled" 342 more
 * pieces of text arrived for six seconds and the whole reply was saved,
 * because the cancel never reached the request or the OpenCode server.
 *
 * A fake OpenCode server keeps writing reply text to `GET /event` until the
 * session is aborted through `POST /session/{id}/abort`, like OpenCode 1.x,
 * and answers the message request only when the run ends.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPlugin, OpenCodeSdkAdapter } from "../index.js";

const SESSION = "ses_cancel";
const enc = new TextEncoder();

function sse(event: Record<string, unknown>): Uint8Array {
  return enc.encode(`data: ${JSON.stringify(event)}\n\n`);
}

interface FakeRun {
  url: string;
  /** Abort calls the server received, in order. */
  aborts: string[];
  /** Text pieces the server wrote, in order. */
  written: number;
  stop: () => void;
}

const stops: Array<() => void> = [];
const dirs: string[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/**
 * A server whose run writes one piece of text every 20 ms for up to
 * `pieces` pieces, or until it is aborted; then the message request answers
 * (with the aborted error, as OpenCode does, or with the whole reply).
 */
function fakeRun(pieces = 200): FakeRun {
  let subscriber: ReadableStreamDefaultController<Uint8Array> | null = null;
  let aborted = false;
  const state: FakeRun = { url: "", aborts: [], written: 0, stop: () => {} };
  const server = Bun.serve({
    port: 0,
    idleTimeout: 30,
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
      if (url.pathname === `/session/${SESSION}/abort`) {
        state.aborts.push(req.method);
        aborted = true;
        return Response.json(true);
      }
      if (url.pathname === `/session/${SESSION}/message`) {
        const write = (event: Record<string, unknown>) => {
          try {
            subscriber?.enqueue(sse(event));
          } catch {
            subscriber = null;
          }
        };
        write({
          type: "message.updated",
          properties: {
            info: { id: "m2", role: "assistant", sessionID: SESSION },
          },
        });
        write({
          type: "message.part.updated",
          properties: {
            part: {
              id: "p2",
              messageID: "m2",
              sessionID: SESSION,
              type: "text",
            },
          },
        });
        let text = "";
        for (let i = 0; i < pieces && !aborted; i++) {
          const piece = `word${i} `;
          text += piece;
          state.written++;
          write({
            type: "message.part.delta",
            properties: {
              sessionID: SESSION,
              messageID: "m2",
              partID: "p2",
              field: "text",
              delta: piece,
            },
          });
          await Bun.sleep(20);
        }
        return Response.json(
          aborted
            ? {
                info: {
                  id: "m2",
                  error: {
                    name: "MessageAbortedError",
                    data: { message: "Aborted" },
                  },
                },
                parts: [],
              }
            : {
                info: { id: "m2" },
                parts: [{ type: "text", text: text.trim() }],
              },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  state.url = `http://127.0.0.1:${server.port}`;
  state.stop = () => server.stop(true);
  stops.push(state.stop);
  return state;
}

const config = { name: "t", agentType: "opencode" };

describe("cancel of an OpenCode reply (BOFF-36870)", () => {
  it("stops the text, stops OpenCode's run and rejects as cancelled", async () => {
    const run = fakeRun();
    const adapter = new OpenCodeSdkAdapter(async () => run.url);
    const controller = new AbortController();
    const chunks: Array<{ type: string; content: string }> = [];
    let afterCancel = 0;
    const reply = adapter.streamPrompt(
      "write a long story",
      "opencode/big-pickle",
      config,
      (chunk) => {
        if (controller.signal.aborted) afterCancel++;
        chunks.push(chunk);
        if (chunks.length === 5) controller.abort();
      },
      SESSION,
      { signal: controller.signal },
    );
    await expect(reply).rejects.toThrow("Request cancelled");
    // Give late events a chance to arrive: none may be forwarded.
    await Bun.sleep(150);
    expect(afterCancel).toBe(0);
    expect(chunks).toHaveLength(5);
    expect(chunks.some((c) => c.type === "done")).toBe(false);
    expect(run.aborts).toEqual(["POST"]);
    // The server stopped writing soon after the cancel, not after 200 pieces.
    expect(run.written).toBeLessThan(20);
  });

  it("does not start a reply that was cancelled before it was sent", async () => {
    const run = fakeRun();
    const adapter = new OpenCodeSdkAdapter(async () => run.url);
    const controller = new AbortController();
    controller.abort();
    await expect(
      adapter.streamPrompt(
        "hello",
        "opencode/big-pickle",
        config,
        () => {},
        SESSION,
        { signal: controller.signal },
      ),
    ).rejects.toThrow("Request cancelled");
    expect(run.written).toBe(0);
  });

  it("cancels a reply that is not streamed (sendPrompt) the same way", async () => {
    const run = fakeRun();
    const adapter = new OpenCodeSdkAdapter(async () => run.url);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await expect(
      adapter.sendPrompt("hello", "opencode/big-pickle", config, SESSION, {
        signal: controller.signal,
      }),
    ).rejects.toThrow("Request cancelled");
    expect(run.aborts).toEqual(["POST"]);
    expect(run.written).toBeLessThan(20);
  });

  it("still answers the whole reply when nobody cancels", async () => {
    const run = fakeRun(5);
    const adapter = new OpenCodeSdkAdapter(async () => run.url);
    const chunks: string[] = [];
    const result = await adapter.streamPrompt(
      "short",
      "opencode/big-pickle",
      config,
      (chunk) => {
        if (chunk.type === "text") chunks.push(chunk.content);
      },
      SESSION,
      { signal: new AbortController().signal },
    );
    expect(result.content).toBe("word0 word1 word2 word3 word4");
    expect(chunks.join("")).toBe(result.content);
    expect(run.aborts).toEqual([]);
  });

  it("cancelRequest of the provider reaches the running reply", async () => {
    const run = fakeRun();
    const dataDir = mkdtempSync(join(tmpdir(), "opencode-cancel-"));
    dirs.push(dataDir);
    const plugin = createPlugin({ name: "cancel-test", dataDir });
    const provider = plugin.providers!.ai as unknown as {
      adapter: OpenCodeSdkAdapter | null;
      currentMode: string | null;
      sessions: Map<string, { remoteSessionId: string | null; status: string }>;
      createSession(c: typeof config): Promise<{ id: string }>;
      streamPrompt(
        id: string,
        prompt: string,
        context: undefined,
        onChunk: (chunk: { type: string; content: string }) => void,
      ): Promise<unknown>;
      cancelRequest(id: string): Promise<void>;
      getSessionStatus(id: string): Promise<string>;
    };
    provider.currentMode = "sdk";
    provider.adapter = new OpenCodeSdkAdapter(async () => run.url);
    const { id } = await provider.createSession(config);
    provider.sessions.get(id)!.remoteSessionId = SESSION;

    let texts = 0;
    let afterCancel = 0;
    let cancelled = false;
    const reply = provider.streamPrompt(
      id,
      "long story",
      undefined,
      (chunk) => {
        if (chunk.type !== "text") return;
        if (cancelled) afterCancel++;
        texts++;
        if (texts === 3) {
          cancelled = true;
          void provider.cancelRequest(id);
        }
      },
    );
    await expect(reply).rejects.toThrow("Request cancelled");
    await Bun.sleep(150);
    expect(afterCancel).toBe(0);
    expect(run.aborts).toEqual(["POST"]);
    // A cancelled request is no error: the session takes the next prompt.
    expect(await provider.getSessionStatus(id)).toBe("active");
  });

  it("a cancelled request that settles late leaves a newer prompt's status alone", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "opencode-cancel-"));
    dirs.push(dataDir);
    const plugin = createPlugin({ name: "cancel-race", dataDir });
    const provider = plugin.providers!.ai as unknown as {
      sessions: Map<
        string,
        { status: string; abortController: AbortController | null }
      >;
      createSession(c: typeof config): Promise<{ id: string }>;
      settleFailedRequest(
        session: { status: string; abortController: AbortController | null },
        controller: AbortController,
      ): void;
    };
    const { id } = await provider.createSession(config);
    const session = provider.sessions.get(id)!;
    const old = new AbortController();
    old.abort();
    // A new prompt started while the old one waited for OpenCode's stop.
    const newer = new AbortController();
    session.abortController = newer;
    session.status = "processing";
    provider.settleFailedRequest(session, old);
    expect(session.status).toBe("processing");
    expect(session.abortController).toBe(newer);

    // Without a newer prompt the cancelled session is ready again.
    session.abortController = null;
    provider.settleFailedRequest(session, old);
    expect(session.status).toBe("active");
  });

  it("sends the next prompt only after OpenCode took the stop of the cancelled one", async () => {
    const order: string[] = [];
    let messages = 0;
    let release: () => void = () => {};
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === `/session/${SESSION}/abort`) {
          order.push("abort:start");
          await Bun.sleep(200);
          order.push("abort:done");
          release();
          return Response.json(true);
        }
        if (url.pathname === `/session/${SESSION}/message`) {
          messages++;
          order.push(`message:${messages}`);
          if (messages === 1) {
            // The first run ends only when it is stopped.
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return Response.json({ info: { id: "m1" }, parts: [] });
          }
          return Response.json({
            info: { id: "m2" },
            parts: [{ type: "text", text: "second" }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    stops.push(() => server.stop(true));
    const url = `http://127.0.0.1:${server.port}`;
    const adapter = new OpenCodeSdkAdapter(async () => url);
    const controller = new AbortController();
    const first = adapter.sendPrompt(
      "one",
      "opencode/big-pickle",
      config,
      SESSION,
      {
        signal: controller.signal,
      },
    );
    const firstError = first.catch((err: unknown) => err);
    while (messages === 0) await Bun.sleep(5);
    controller.abort();
    const second = await adapter.sendPrompt(
      "two",
      "opencode/big-pickle",
      config,
      SESSION,
    );
    expect(String(await firstError)).toContain("Request cancelled");
    expect(second.content).toBe("second");
    expect(order).toEqual([
      "message:1",
      "abort:start",
      "abort:done",
      "message:2",
    ]);
  });
});
