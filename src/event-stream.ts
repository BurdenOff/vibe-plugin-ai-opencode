/**
 * Live reply text from the OpenCode server's event stream (BOFF-36870).
 *
 * `POST /session/{id}/message` answers only when the reply is complete, so a
 * reply used to reach the chat in one piece at the end. While it runs, the
 * server's `GET /event` stream (server-sent events) reports every change:
 * `message.updated` names each message and its role, `message.part.updated`
 * names each part and its type (sometimes with its whole text so far), and
 * `message.part.delta` carries new text of a part. The reader below turns
 * these into reply text for one session.
 *
 * A reply with tool steps has one assistant message per step. The message
 * endpoint returns only the last one, but the chat shows (and saves) what was
 * streamed, so the reply text is the text of every assistant message of the
 * turn, in order, separated by a blank line; for the usual one-step reply that
 * is exactly the text the message endpoint returns.
 *
 * Bytes from the network can end in the middle of a line or of a UTF-8
 * character, so lines are cut only at a newline and decoded with a streaming
 * decoder.
 */

/** Splits a byte stream into complete text lines (empty lines included). */
export class LineSplitter {
  private readonly decoder = new TextDecoder();
  private pending = "";

  push(bytes: Uint8Array): string[] {
    this.pending += this.decoder.decode(bytes, { stream: true });
    const lines: string[] = [];
    let index = this.pending.indexOf("\n");
    while (index !== -1) {
      lines.push(this.pending.slice(0, index).replace(/\r$/, ""));
      this.pending = this.pending.slice(index + 1);
      index = this.pending.indexOf("\n");
    }
    return lines;
  }
}

/**
 * Collects server-sent events: `data:` lines up to an empty line form one
 * event; other fields (`event:`, `id:`, comments) are not needed here.
 */
export class SseParser {
  private readonly lines = new LineSplitter();
  private data: string[] = [];

  push(bytes: Uint8Array): string[] {
    const events: string[] = [];
    for (const line of this.lines.push(bytes)) {
      if (line === "") {
        if (this.data.length) events.push(this.data.join("\n"));
        this.data = [];
      } else if (line.startsWith("data:")) {
        this.data.push(line.slice(5).replace(/^ /, ""));
      }
    }
    return events;
  }
}

/** Between the text of two assistant messages (tool steps) of one turn. */
const MESSAGE_SEPARATOR = "\n\n";

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * The reply text of one OpenCode session, built from its events. `onText`
 * gets each new piece of the turn's text (separators included) in order.
 */
export class OpenCodeTurnText {
  private readonly roles = new Map<string, string>();
  private readonly partTypes = new Map<string, string>();
  private readonly partMessages = new Map<string, string>();
  private readonly partText = new Map<string, string>();
  /** Assistant message ids in the order their text started. */
  private readonly order: string[] = [];
  private readonly messageText = new Map<string, string>();
  /** Where each message's text starts in `raw`. */
  private readonly messageStart = new Map<string, number>();
  /** Everything passed to `onText`, separators included. */
  private raw = "";

  constructor(
    private readonly sessionId: string,
    private readonly onText: (piece: string) => void,
  ) {}

  /** Feed one event (the JSON of a `data:` payload). */
  handle(json: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return;
    }
    const event = record(parsed);
    const props = record(event?.["properties"]);
    if (!event || !props) return;
    switch (event["type"]) {
      case "message.updated": {
        const info = record(props["info"]);
        const id = text(info?.["id"]);
        const role = text(info?.["role"]);
        if (info?.["sessionID"] !== this.sessionId || !id || !role) return;
        this.roles.set(id, role);
        return;
      }
      case "message.part.updated": {
        const part = record(props["part"]);
        if (part?.["sessionID"] !== this.sessionId) return;
        const id = text(part["id"]);
        const type = text(part["type"]);
        const messageId = text(part["messageID"]);
        if (!id || !type || !messageId) return;
        this.partTypes.set(id, type);
        this.partMessages.set(id, messageId);
        // Some models send whole snapshots instead of deltas.
        const snapshot = text(part["text"]);
        const known = this.partText.get(id) ?? "";
        if (
          snapshot !== undefined &&
          snapshot.length > known.length &&
          snapshot.startsWith(known)
        ) {
          this.add(id, snapshot.slice(known.length));
        }
        return;
      }
      case "message.part.delta": {
        if (props["sessionID"] !== this.sessionId) return;
        if (props["field"] !== "text") return;
        const id = text(props["partID"]);
        const delta = text(props["delta"]);
        const messageId = text(props["messageID"]);
        if (!id || !delta) return;
        if (messageId && !this.partMessages.has(id)) {
          this.partMessages.set(id, messageId);
        }
        this.add(id, delta);
        return;
      }
      default:
        return;
    }
  }

  private add(partId: string, piece: string): void {
    this.partText.set(partId, (this.partText.get(partId) ?? "") + piece);
    // Reasoning, tool output and the user's own message are no reply text.
    if (this.partTypes.get(partId) !== "text") return;
    const messageId = this.partMessages.get(partId);
    if (!messageId || this.roles.get(messageId) !== "assistant") return;
    if (!this.messageText.has(messageId)) {
      if (this.raw.trim()) this.send(MESSAGE_SEPARATOR);
      this.order.push(messageId);
      this.messageText.set(messageId, "");
      this.messageStart.set(messageId, this.raw.length);
    }
    this.messageText.set(
      messageId,
      (this.messageText.get(messageId) ?? "") + piece,
    );
    this.send(piece);
  }

  private send(piece: string): void {
    this.raw += piece;
    this.onText(piece);
  }

  /**
   * The whole reply: the streamed text of the assistant messages before the
   * last one, then the last message's text as the message endpoint returned
   * it (`finalText`, trimmed). When the streamed text of the last message is
   * the same text, it is used as streamed, so the reply starts with exactly
   * what was shown.
   */
  replyText(finalMessageId: string | undefined, finalText: string): string {
    const start =
      finalMessageId !== undefined
        ? this.messageStart.get(finalMessageId)
        : undefined;
    if (start === undefined || finalMessageId === undefined) {
      const separator = this.raw.trim() && finalText ? MESSAGE_SEPARATOR : "";
      return (this.raw + separator + finalText).trim();
    }
    const streamed = this.messageText.get(finalMessageId) ?? "";
    return (this.raw.slice(0, start) + finalBody(streamed, finalText)).trim();
  }
}

/**
 * The last message's text for the reply. The message endpoint returns it
 * trimmed, but its streamed start may carry white space (a newline after a
 * tool step) that was already shown. That start is kept whenever the
 * streamed text leads into the final text, so the reply continues what was
 * shown instead of changing it.
 */
function finalBody(streamed: string, finalText: string): string {
  if (streamed.trim() === finalText) return streamed;
  const lead = /^\s*/u.exec(streamed)?.[0] ?? "";
  const shown = streamed.slice(lead.length).replace(/\s+$/u, "");
  return finalText.startsWith(shown) ? lead + finalText : finalText;
}

/**
 * Forwards streamed text so that everything sent adds up to the final reply,
 * which is trimmed: leading and trailing white space is held back until text
 * follows it, and `finish` sends whatever the final reply has beyond what was
 * sent. The chat saves the sent pieces as the reply, so they must match it.
 */
export class TrimmedTextForwarder {
  private raw = "";
  private sent = "";

  constructor(private readonly emit: (piece: string) => void) {}

  push(delta: string): void {
    this.raw += delta;
    const visible = this.raw.trimStart().replace(/\s+$/u, "");
    if (visible.length > this.sent.length && visible.startsWith(this.sent)) {
      this.emit(visible.slice(this.sent.length));
      this.sent = visible;
    }
  }

  get text(): string {
    return this.sent;
  }

  /**
   * Send the part of the final reply that is still missing. False when the
   * sent text is not the start of the final reply (nothing more is sent).
   */
  finish(finalText: string): boolean {
    if (!finalText.startsWith(this.sent)) return false;
    const rest = finalText.slice(this.sent.length);
    if (rest) this.emit(rest);
    this.sent = finalText;
    return true;
  }
}
