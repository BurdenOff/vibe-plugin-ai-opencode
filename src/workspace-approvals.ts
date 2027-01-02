/**
 * Asks the person through the workspace's command approvals (BOFF-36881).
 *
 * The VibeControls service keeps interactive per-command approvals
 * (`requestCommandApproval`, BOFF-7057); the AI page shows a pending one as a
 * card in the session, where the person approves it once, for the session, or
 * denies it. The agent files the request with its own workspace credentials
 * (`HostServices.workspaceQuery`) and reads the decision back until it is
 * settled. The service fails closed: an approval nobody answers in time is
 * TIMED_OUT, which is a refusal here too.
 *
 * Every path ends in a decision. When the request cannot be filed (the agent
 * is not connected, or the workspace refuses it), the command is refused at
 * once, with a note for the person that says why and what to do.
 */
import type { PermissionAsk, PermissionDecision } from "./permission-relay.js";
import { describeAsk, refusalNote } from "./permission-relay.js";

/** The parts of the agent's host services the approvals need. */
export interface ApprovalHost {
  workspaceQuery?<T = Record<string, unknown>>(
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<{ data?: T; errors?: Array<{ message: string }> }>;
  isGatewayConfigured?(): boolean;
  getAgentRecordId?(): Promise<string | null>;
}

export interface ApprovalRequestContext {
  /** The VibeControls AI session (the id the AI page shows the card for). */
  sessionId: string;
  workingDirectory?: string;
  /** Aborted when the request is cancelled: stop waiting. */
  signal?: AbortSignal;
}

export interface WorkspaceApprovalsOptions {
  /** How long the person has to answer (the service allows 5 s to 5 min). */
  timeoutMs?: number;
  /** How often the decision is read. */
  pollMs?: number;
  /** The longest one call to the workspace may take. */
  rpcTimeoutMs?: number;
  log?: (message: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Three minutes: well inside OpenCode's and the chat's own limits. */
export const APPROVAL_TIMEOUT_MS = 180_000;
const POLL_MS = 2_000;
/** Extra time after the deadline for the service to settle the approval. */
const SETTLE_GRACE_MS = 10_000;

const REQUEST_APPROVAL = /* GraphQL */ `
  mutation RequestOpenCodeCommandApproval(
    $input: RequestCommandApprovalInput!
  ) {
    requestCommandApproval(input: $input) {
      id
      status
      expiresAt
      decisionScope
      decisionReason
    }
  }
`;

const READ_APPROVAL = /* GraphQL */ `
  query OpenCodeCommandApproval($id: ID!) {
    commandApproval(id: $id) {
      id
      status
      decisionScope
      decisionReason
    }
  }
`;

interface ApprovalRow {
  id: string;
  status: string;
  expiresAt?: string;
  decisionScope?: string | null;
  decisionReason?: string | null;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The longest one call to the workspace may take. */
const RPC_TIMEOUT_MS = 15_000;

class RpcAbandoned extends Error {}

/**
 * `work`, or a rejection once `ms` passed or `signal` aborted: a workspace
 * call that never answers must not hold the turn past the approval's limit.
 */
function bounded<T>(
  work: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (reason: string): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new RpcAbandoned(reason));
    };
    const onAbort = (): void => stop("cancelled");
    const timer = setTimeout(
      () => stop(`no answer within ${Math.round(ms / 1000)} s`),
      Math.max(1, ms),
    );
    if (signal?.aborted) return stop("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** Marks an approval for the session; decide() answers it with "once". */
const APPROVED_FOR_SESSION: PermissionDecision = { reply: "once" };

const CANCELLED: PermissionDecision = {
  reply: "reject",
  message: "The request was cancelled.",
};

function refuse(
  ask: PermissionAsk,
  reason: string,
  toModel: string,
): PermissionDecision {
  return { reply: "reject", message: toModel, note: refusalNote(ask, reason) };
}

/**
 * The key of a command the person allowed for a session: the kind of request
 * and exactly what it is about, so an approval for the session covers the
 * same command again and nothing else.
 */
function sessionApprovalKey(ask: PermissionAsk): string {
  return JSON.stringify([ask.permission, describeAsk(ask), ask.patterns]);
}

export class WorkspaceApprovals {
  /**
   * Commands the person allowed for the rest of a session, by VibeControls
   * session. OpenCode's own "always" is not used for this: it allows a whole
   * command family (`rm *` for `rm -rf build`) for every session of the
   * folder on the server, which is far more than the card promises.
   */
  private readonly allowedForSession = new Map<string, Set<string>>();
  private readonly timeoutMs: number;
  private readonly pollMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly log: (message: string) => void;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    private readonly host: () => ApprovalHost | null,
    options: WorkspaceApprovalsOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS;
    this.pollMs = options.pollMs ?? POLL_MS;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
    this.log = options.log ?? (() => {});
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** The person's decision on `ask`, or a refusal; always settles. */
  async decide(
    ask: PermissionAsk,
    context: ApprovalRequestContext,
  ): Promise<PermissionDecision> {
    if (
      this.allowedForSession
        .get(context.sessionId)
        ?.has(sessionApprovalKey(ask))
    ) {
      return { reply: "once" };
    }
    const host = this.host();
    const query = host?.workspaceQuery?.bind(host);
    if (!host || !query || host.isGatewayConfigured?.() === false) {
      return refuse(
        ask,
        "this agent is not connected to a workspace, so it could not ask you",
        "The command was not run: nobody can approve commands for this session. Do not retry it; tell the user what you wanted to run.",
      );
    }
    const { signal } = context;
    const agentId = host.getAgentRecordId
      ? await bounded(host.getAgentRecordId(), this.rpcTimeoutMs, signal).catch(
          () => null,
        )
      : null;
    if (signal?.aborted) return CANCELLED;
    let created: ApprovalRow | null = null;
    try {
      const res = await bounded(
        query<{ requestCommandApproval?: ApprovalRow }>(REQUEST_APPROVAL, {
          input: {
            sessionId: context.sessionId,
            ...(agentId ? { agentId } : {}),
            provider: "opencode",
            toolName: ask.permission,
            command: describeAsk(ask),
            ...(context.workingDirectory
              ? { workingDirectory: context.workingDirectory }
              : {}),
            timeoutMs: this.timeoutMs,
            metadata: { opencodeRequestId: ask.id, patterns: ask.patterns },
          },
        }),
        this.rpcTimeoutMs,
        signal,
      );
      created = res.data?.requestCommandApproval ?? null;
      if (!created?.id) {
        this.log(
          `Approval request refused: ${res.errors?.map((e) => e.message).join("; ") || "no approval returned"}`,
        );
      }
    } catch (err) {
      this.log(
        `Approval request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (signal?.aborted) return CANCELLED;
    if (!created?.id) {
      return refuse(
        ask,
        "the workspace did not take the approval request, so you could not be asked",
        "The command was not run: it could not be put to the user for approval. Do not retry it; tell the user what you wanted to run.",
      );
    }
    const decision = await this.waitForDecision(
      ask,
      created,
      query,
      context.signal,
    );
    if (decision === APPROVED_FOR_SESSION) {
      let allowed = this.allowedForSession.get(context.sessionId);
      if (!allowed) {
        allowed = new Set();
        this.allowedForSession.set(context.sessionId, allowed);
      }
      allowed.add(sessionApprovalKey(ask));
      return { reply: "once" };
    }
    return decision;
  }

  /** Forgets the commands allowed for a session that ended. */
  forgetSession(sessionId: string): void {
    this.allowedForSession.delete(sessionId);
  }

  private async waitForDecision(
    ask: PermissionAsk,
    created: ApprovalRow,
    query: NonNullable<ApprovalHost["workspaceQuery"]>,
    signal: AbortSignal | undefined,
  ): Promise<PermissionDecision> {
    const expires = Date.parse(created.expiresAt ?? "");
    const deadline =
      (Number.isFinite(expires) ? expires : Date.now() + this.timeoutMs) +
      SETTLE_GRACE_MS;
    let row: ApprovalRow = created;
    while (row.status === "PENDING") {
      if (signal?.aborted) return CANCELLED;
      if (Date.now() >= deadline) break;
      await this.sleep(this.pollMs, signal);
      if (signal?.aborted) continue;
      try {
        const res = await bounded(
          query<{ commandApproval?: ApprovalRow | null }>(READ_APPROVAL, {
            id: created.id,
          }),
          Math.min(this.rpcTimeoutMs, deadline - Date.now()),
          signal,
        );
        if (res.data?.commandApproval) row = res.data.commandApproval;
      } catch (err) {
        // A failed read is tried again until the deadline.
        this.log(
          `Approval read failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    switch (row.status) {
      case "APPROVED":
        return row.decisionScope === "SESSION"
          ? APPROVED_FOR_SESSION
          : { reply: "once" };
      case "DENIED": {
        const reason = row.decisionReason?.trim();
        return {
          reply: "reject",
          message: reason
            ? `The user denied this command: ${reason}`
            : "The user denied this command. Do not retry it.",
        };
      }
      case "CANCELLED":
        return {
          reply: "reject",
          message: "The approval request was cancelled.",
        };
      default:
        return refuse(
          ask,
          `nobody answered the approval request within ${Math.round(this.timeoutMs / 60_000) || 1} minute(s)`,
          "The command was not run: nobody approved it in time. Do not retry it; tell the user what you wanted to run.",
        );
    }
  }
}
