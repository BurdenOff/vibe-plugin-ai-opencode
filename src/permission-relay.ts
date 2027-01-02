/**
 * Answers OpenCode's permission requests (BOFF-36881).
 *
 * With an "ask" rule (Accept edits asks before every shell command) OpenCode
 * stops the run and waits for an answer to `permission.asked`. Nothing
 * answered it, so the turn hung until the request timed out after five
 * minutes with only "The operation timed out.".
 *
 * The relay reads the permission requests of a turn from the server's event
 * stream, for the turn's session and the sessions it starts (subagents), and
 * answers each one exactly once with what a decider returns: the person's
 * decision through the workspace's command approvals, or a refusal when
 * nobody can answer. A refusal does not end the run: OpenCode tells the model,
 * which goes on without the command.
 */

/** A permission request of OpenCode, as the relay passes it on. */
export interface PermissionAsk {
  /** OpenCode's request id (`per_...`). */
  id: string;
  /** The OpenCode session that asks (the turn's session or a subagent's). */
  sessionId: string;
  /** What is asked for: `bash`, `edit`, `webfetch`, `external_directory`... */
  permission: string;
  /** What the request is about, such as the shell command. */
  patterns: string[];
  /** The shell command, when OpenCode names one. */
  command?: string;
  /** OpenCode 2 requests are answered on another route. */
  api: "v1" | "v2";
}

/** The answer to a permission request. */
export interface PermissionDecision {
  /** `once` and `always` allow (always: the same kind for this session). */
  reply: "once" | "always" | "reject";
  /** Told to the model together with a refusal. */
  message?: string;
  /**
   * Added to the end of the reply for the person, for a refusal nobody
   * decided (no way to ask, no answer in time).
   */
  note?: string;
}

/**
 * Decides one permission request; must settle (never wait forever). `signal`
 * is aborted when OpenCode settled the request by itself (see
 * PermissionRelay.handle), so nobody needs to be asked any more.
 */
export type PermissionDecider = (
  ask: PermissionAsk,
  signal: AbortSignal,
) => Promise<PermissionDecision>;

/** Sends the decision to OpenCode. */
export type PermissionReplier = (
  ask: PermissionAsk,
  decision: PermissionDecision,
) => Promise<void>;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

/**
 * Reads a permission request from one event (the JSON of a `data:` payload),
 * or null when the event is none.
 */
export function parsePermissionAsk(
  event: Record<string, unknown>,
): PermissionAsk | null {
  const props = record(event["properties"]);
  if (!props) return null;
  const id = text(props["id"]);
  const sessionId = text(props["sessionID"]);
  if (!id || !sessionId) return null;
  const metadata = record(props["metadata"]);
  const command = text(metadata?.["command"]);
  if (event["type"] === "permission.asked") {
    const permission = text(props["permission"]);
    if (!permission) return null;
    return {
      id,
      sessionId,
      permission,
      patterns: strings(props["patterns"]),
      ...(command ? { command } : {}),
      api: "v1",
    };
  }
  if (event["type"] === "permission.v2.asked") {
    const permission = text(props["action"]);
    if (!permission) return null;
    return {
      id,
      sessionId,
      permission,
      patterns: strings(props["resources"]),
      ...(command ? { command } : {}),
      api: "v2",
    };
  }
  return null;
}

/** The session an event belongs to, if it names one. */
function eventSessionId(event: Record<string, unknown>): string | undefined {
  const props = record(event["properties"]);
  if (!props) return undefined;
  return (
    text(props["sessionID"]) ??
    text(record(props["info"])?.["sessionID"]) ??
    text(record(props["part"])?.["sessionID"]) ??
    (typeof event["type"] === "string" && event["type"].startsWith("session.")
      ? text(record(props["info"])?.["id"])
      : undefined)
  );
}

/** What a request is about, for the person: the command or the patterns. */
export function describeAsk(ask: PermissionAsk): string {
  return ask.command ?? (ask.patterns.join(", ") || ask.permission);
}

/**
 * The relay for one turn. Feed it every event of the server's stream; it
 * answers the permission requests of the turn's sessions and reports the
 * turn's activity.
 */
export class PermissionRelay {
  /** The turn's session and the subagent sessions it started. */
  private readonly sessions: Set<string>;
  private readonly handled = new Set<string>();
  /** Requests still being decided, to stop when OpenCode settles them. */
  private readonly deciding = new Map<string, AbortController>();
  private readonly pending = new Set<Promise<void>>();
  private readonly notes: string[] = [];
  private waitingCount = 0;

  constructor(
    sessionId: string,
    private readonly decide: PermissionDecider,
    private readonly reply: PermissionReplier,
    /** Called for every event of the turn's sessions. */
    private readonly onActivity: () => void = () => {},
    private readonly log: (message: string) => void = () => {},
  ) {
    this.sessions = new Set([sessionId]);
  }

  /** Feed one event (already parsed). */
  handle(event: Record<string, unknown>): void {
    const type = event["type"];
    if (type === "session.created" || type === "session.updated") {
      const info = record(record(event["properties"])?.["info"]);
      const id = text(info?.["id"]);
      const parent = text(info?.["parentID"]);
      if (id && parent && this.sessions.has(parent)) this.sessions.add(id);
    }
    const session = eventSessionId(event);
    if (!session || !this.sessions.has(session)) return;
    this.onActivity();
    if (type === "permission.replied" || type === "permission.v2.replied") {
      // OpenCode settled the request itself: a refusal of another request of
      // the session rejects all of them, an "always" allows the matching
      // ones. Whatever the person would decide no longer matters, so the
      // turn does not wait for it.
      const requestId = text(record(event["properties"])?.["requestID"]);
      if (requestId) this.deciding.get(requestId)?.abort();
      return;
    }
    const ask = parsePermissionAsk(event);
    if (!ask || this.handled.has(ask.id)) return;
    this.handled.add(ask.id);
    const work = this.answer(ask).finally(() => {
      this.pending.delete(work);
    });
    this.pending.add(work);
  }

  /** Whether a request is waiting for its decision (the person may be slow). */
  get waiting(): boolean {
    return this.waitingCount > 0;
  }

  /** Notes for the person, one per refusal nobody decided. */
  get refusalNotes(): readonly string[] {
    return this.notes;
  }

  /** Waits until every request seen so far has been answered. */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  private async answer(ask: PermissionAsk): Promise<void> {
    this.waitingCount++;
    const settledElsewhere = new AbortController();
    this.deciding.set(ask.id, settledElsewhere);
    let decision: PermissionDecision;
    try {
      decision = await this.decide(ask, settledElsewhere.signal);
    } catch (err) {
      // A decider must not fail, but a refusal is the safe answer if it does.
      this.log(
        `Permission decision failed for ${ask.permission}: ${err instanceof Error ? err.message : String(err)}`,
      );
      decision = {
        reply: "reject",
        message: "The command was not allowed: no decision could be made.",
        note: refusalNote(ask, "no decision could be made"),
      };
    } finally {
      this.deciding.delete(ask.id);
      this.waitingCount--;
      this.onActivity();
    }
    // Nothing left to answer, and no note: nobody was refused anything.
    if (settledElsewhere.signal.aborted) return;
    if (decision.note && !this.notes.includes(decision.note)) {
      this.notes.push(decision.note);
    }
    try {
      await this.reply(ask, decision);
    } catch (err) {
      this.log(
        `Could not answer OpenCode's ${ask.permission} request: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/** The note for a refusal nobody decided, added to the end of the reply. */
export function refusalNote(ask: PermissionAsk, reason: string): string {
  const what =
    ask.permission === "bash"
      ? `run \`${describeAsk(ask)}\``
      : `use ${ask.permission} (${describeAsk(ask)})`;
  const next =
    ask.permission === "bash"
      ? "Run the command yourself, or choose Full Auto for sessions that should run commands."
      : "Choose Full Auto for sessions that should do this without asking.";
  return `OpenCode wanted to ${what} and was not allowed: ${reason}. ${next}`;
}

/** The reply text with the notes for the person at its end. */
export function withRefusalNotes(
  content: string,
  notes: readonly string[],
): string {
  if (!notes.length) return content;
  const block = notes.map((note) => `> ${note}`).join("\n>\n");
  return content ? `${content}\n\n${block}` : block;
}
