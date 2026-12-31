/**
 * Live reply text from the OpenCode server's event stream (BOFF-36870).
 *
 * A fake OpenCode server answers `POST /session/{id}/message` only after the
 * whole reply, like OpenCode 1.x, and meanwhile writes the reply's events to
 * `GET /event` over time, with one event and one UTF-8 character split across
 * two network writes.
 */
import { afterEach, describe, expect, it } from "bun:test";

import {
  LineSplitter,
  OpenCodeTurnText,
  SseParser,
  TrimmedTextForwarder,
} from "../event-stream.js";
import { OpenCodeSdkAdapter } from "../index.js";

const SESSION = "ses_test";
const enc = new TextEncoder();

function sse(event: Record<string, unknown>): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function messageUpdated(id: string, role: string, session = SESSION) {
  return sse({
    type: "message.updated",
    properties: { info: { id, role, sessionID: session } },
  });
}

function partUpdated(
  id: string,
  messageID: string,
  type: string,
  text?: string,
  session = SESSION,
) {
  return sse({
    type: "message.part.updated",
    properties: {
      sessionID: session,
      part: {
        id,
        messageID,
        sessionID: session,
        type,
        ...(text !== undefined ? { text } : {}),
      },
    },
  });
}

function delta(partID: string, messageID: string, text: string) {
  return sse({
    type: "message.part.delta",
    properties: {
      sessionID: SESSION,
      messageID,
      partID,
      field: "text",
      delta: text,
    },
  });
}

type Write = string | Uint8Array | { sleep: number };

interface FakeServer {
  url: string;
  stop: () => void;
}

const servers: FakeServer[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
});

/**
 * Starts a fake server. `writes` go to every `/event` subscriber once the
 * message is posted; the message answer is sent after the last write.
 */
function fakeServer(
  writes: Write[],
  answer: Record<string, unknown>,
  options: { events?: boolean } = {},
): FakeServer {
  let subscriber: ReadableStreamDefaultController<Uint8Array> | null = null;
  const server = Bun.serve({
    port: 0,
    idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/event") {
        if (options.events === false)
          return new Response("no", { status: 404 });
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            subscriber = controller;
            controller.enqueue(
              enc.encode(sse({ type: "server.connected", properties: {} })),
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
      if (url.pathname === `/session/${SESSION}/message`) {
        for (const write of writes) {
          if (typeof write === "object" && "sleep" in write) {
            await Bun.sleep(write.sleep);
            continue;
          }
          subscriber?.enqueue(
            typeof write === "string" ? enc.encode(write) : write,
          );
        }
        await Bun.sleep(20);
        return Response.json(answer);
      }
      return new Response("not found", { status: 404 });
    },
  });
  const fake = {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
  servers.push(fake);
  return fake;
}

function adapterFor(url: string): OpenCodeSdkAdapter {
  return new OpenCodeSdkAdapter(async () => url);
}

async function stream(adapter: OpenCodeSdkAdapter): Promise<{
  chunks: Array<{ type: string; content: string; at: number }>;
  content: string;
}> {
  const chunks: Array<{ type: string; content: string; at: number }> = [];
  const started = Date.now();
  const result = await adapter.streamPrompt(
    "tell me",
    "opencode/big-pickle",
    { name: "t", agentType: "opencode" },
    (c) => chunks.push({ ...c, at: Date.now() - started }),
    SESSION,
  );
  return { chunks, content: result.content };
}

const textOf = (chunks: Array<{ type: string; content: string }>) =>
  chunks
    .filter((c) => c.type === "text")
    .map((c) => c.content)
    .join("");

describe("OpenCode reply streaming (BOFF-36870)", () => {
  it("sends the reply text while OpenCode writes it", async () => {
    const event = delta("p2", "m2", "Caf\u00e9 is open");
    const bytes = enc.encode(event);
    const cut = event.indexOf("\u00e9") + 1; // inside the two-byte character
    const server = fakeServer(
      [
        messageUpdated("m1", "user"),
        partUpdated("p1", "m1", "text", "tell me"),
        messageUpdated("m2", "assistant"),
        partUpdated("r1", "m2", "reasoning", ""),
        delta("r1", "m2", "thinking about it"),
        partUpdated("p2", "m2", "text", ""),
        delta("p2", "m2", "\n"),
        { sleep: 150 },
        bytes.slice(0, cut),
        { sleep: 150 },
        bytes.slice(cut),
        { sleep: 150 },
        delta("p2", "m2", " until 7.\n"),
        partUpdated("x1", "other", "text", "another session", "ses_other"),
      ],
      {
        info: {
          id: "m2",
          modelID: "big-pickle",
          tokens: { input: 5, output: 7 },
        },
        parts: [{ type: "text", text: "\nCaf\u00e9 is open until 7.\n" }],
      },
    );
    const { chunks, content } = await stream(adapterFor(server.url));
    const text = chunks.filter((c) => c.type === "text");
    expect(text.length).toBeGreaterThanOrEqual(2);
    expect(text.at(-1)!.at - text[0]!.at).toBeGreaterThanOrEqual(100);
    expect(content).toBe("Caf\u00e9 is open until 7.");
    expect(textOf(chunks)).toBe(content);
    expect(chunks.at(-1)).toMatchObject({ type: "done", content: "" });
  });

  it("keeps the text of earlier tool steps, so the shown and saved reply agree", async () => {
    const server = fakeServer(
      [
        messageUpdated("m2", "assistant"),
        partUpdated("p2", "m2", "text", ""),
        delta("p2", "m2", "I will read the file. "),
        partUpdated("t2", "m2", "tool"),
        messageUpdated("m3", "assistant"),
        partUpdated("p3", "m3", "text", ""),
        delta("p3", "m3", "The word is "),
      ],
      {
        info: { id: "m3" },
        parts: [{ type: "text", text: "The word is marmalade." }],
      },
    );
    const { chunks, content } = await stream(adapterFor(server.url));
    expect(content).toBe("I will read the file. \n\nThe word is marmalade.");
    expect(textOf(chunks)).toBe(content);
  });

  it("uses whole-part snapshots when a model sends no deltas", async () => {
    const server = fakeServer(
      [
        messageUpdated("m2", "assistant"),
        partUpdated("p2", "m2", "text", "Hello"),
        { sleep: 50 },
        partUpdated("p2", "m2", "text", "Hello there"),
      ],
      { info: { id: "m2" }, parts: [{ type: "text", text: "Hello there." }] },
    );
    const { chunks, content } = await stream(adapterFor(server.url));
    expect(content).toBe("Hello there.");
    expect(
      chunks.filter((c) => c.type === "text").map((c) => c.content),
    ).toEqual(["Hello", " there", "."]);
  });

  it("answers in one piece when the event stream is not available", async () => {
    const server = fakeServer(
      [],
      { info: { id: "m2" }, parts: [{ type: "text", text: " Whole. " }] },
      { events: false },
    );
    const { chunks, content } = await stream(adapterFor(server.url));
    expect(content).toBe("Whole.");
    expect(chunks.map((c) => [c.type, c.content])).toEqual([
      ["text", "Whole."],
      ["done", ""],
    ]);
  });
});

describe("event-stream helpers (BOFF-36870)", () => {
  it("SseParser joins data lines and ignores other fields", () => {
    const parser = new SseParser();
    expect(
      parser.push(enc.encode(": hi\nevent: x\ndata: a\r\ndata: b\n")),
    ).toEqual([]);
    expect(parser.push(enc.encode("\nid: 1\n\n"))).toEqual(["a\nb"]);
  });

  it("LineSplitter keeps characters split across reads whole", () => {
    const splitter = new LineSplitter();
    const lines: string[] = [];
    for (const byte of enc.encode("\u{1F600}x\n")) {
      lines.push(...splitter.push(Uint8Array.of(byte)));
    }
    expect(lines).toEqual(["\u{1F600}x"]);
  });

  it("OpenCodeTurnText ignores broken and unrelated events", () => {
    const pieces: string[] = [];
    const turn = new OpenCodeTurnText(SESSION, (p) => pieces.push(p));
    turn.handle("not json");
    turn.handle(JSON.stringify({ type: "message.updated" }));
    turn.handle(JSON.stringify({ type: "session.idle", properties: {} }));
    turn.handle(
      JSON.stringify({
        type: "message.part.delta",
        properties: {
          sessionID: SESSION,
          field: "other",
          partID: "p",
          delta: "x",
        },
      }),
    );
    expect(pieces).toEqual([]);
    expect(turn.replyText(undefined, "Final")).toBe("Final");
  });

  it("keeps the streamed lead of a last tool step that was cut short", () => {
    // Step one is complete; step two starts with a newline and only part of
    // it streamed before the message endpoint answered.
    const sent: string[] = [];
    const forwarder = new TrimmedTextForwarder((t) => sent.push(t));
    const turn = new OpenCodeTurnText(SESSION, (p) => forwarder.push(p));
    const feed = (raw: string): void => {
      for (const event of new SseParser().push(enc.encode(raw)))
        turn.handle(event);
    };
    feed(messageUpdated("m1", "assistant"));
    feed(partUpdated("p1", "m1", "text"));
    feed(delta("p1", "m1", "Reading file."));
    feed(messageUpdated("m2", "assistant"));
    feed(partUpdated("p2", "m2", "text"));
    feed(delta("p2", "m2", "\nThe answer is"));
    const reply = turn.replyText("m2", "The answer is 42.");
    expect(reply).toBe("Reading file.\n\n\nThe answer is 42.");
    expect(forwarder.finish(reply)).toBe(true);
    expect(sent.join("")).toBe(reply);
  });

  it("TrimmedTextForwarder reports a final reply that does not continue the stream", () => {
    const sent: string[] = [];
    const forwarder = new TrimmedTextForwarder((t) => sent.push(t));
    forwarder.push("  abc  ");
    expect(sent).toEqual(["abc"]);
    expect(forwarder.finish("xyz")).toBe(false);
    expect(forwarder.text).toBe("abc");
  });
});
