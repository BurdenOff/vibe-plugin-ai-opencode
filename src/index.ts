/**
 * vibe-plugin-opencode
 *
 * OpenCode AI agent provider for VibeControls Agent.
 * Dual-mode: SDK (local HTTP API via fetch) or CLI (`opencode` binary).
 * Auto-detects mode based on available resources.
 */

import { readFileSync, chmodSync, mkdirSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Elysia } from "elysia";
import {
  OpenCodeTurnText,
  SseParser,
  TrimmedTextForwarder,
} from "./event-stream.js";
import {
  PermissionRelay,
  refusalNote,
  withRefusalNotes,
  type PermissionAsk,
  type PermissionDecision,
} from "./permission-relay.js";
import {
  WorkspaceApprovals,
  type ApprovalRequestContext,
} from "./workspace-approvals.js";
import {
  catalogToModelInfos,
  describePromptFailure,
  FORWARDED_KEY_NAMES,
  normalizeRequestedModel,
  parseModelCatalog,
  splitOpenCodeModel,
  type OpenCodeModelCatalog,
  type OpenCodeProvidersResponse,
} from "./models.js";
import {
  hostEnv,
  prereqInstallResult,
  resolveCli,
  type InstallOutcome,
  type VendorCliEnv,
} from "./vendor-cli.js";
import {
  findOpenCode,
  forgetOpenCodeLookup,
  installManagedOpenCode,
  managedOpenCodeBinary,
  newerOpenCode,
  OPENCODE_NPM_SPEC,
  selectedOpenCodeBinary,
  SUPPORTED_OPENCODE_MAJOR,
  type OpenCodeLookup,
} from "./opencode-cli.js";
import type {
  HostServices,
  VibePlugin,
  ProfileContext,
} from "@vibecontrols/plugin-sdk";
import {
  BoundLogger,
  TelemetryEmitter,
  createLifecycleHooks,
} from "@vibecontrols/plugin-sdk";

// ── AI Provider Contract Types ──────────────────────────────────────────
// (provider-specific contract — kept inline; not part of the SDK surface)

type ProviderMode = "sdk" | "cli";

export type PermissionMode = "plan" | "acceptEdits" | "fullAuto";

export const SUPPORTED_PERMISSION_MODES: readonly PermissionMode[] = [
  "plan",
  "acceptEdits",
  "fullAuto",
];

interface AIModelInfo {
  id: string;
  name: string;
  provider: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  supportsStreaming: boolean;
  inputPricePerMToken: number;
  outputPricePerMToken: number;
  /** The model a new session should start with (BOFF-35901). */
  isDefault?: boolean;
}

interface AIProviderCapabilities {
  streaming: boolean;
  vision: boolean;
  fileAttachments: boolean;
  toolUse: boolean;
  mcpSupport: boolean;
  voiceMode: boolean;
  cancelSupport: boolean;
  modelListing: boolean;
  supportedPermissionModes?: PermissionMode[];
}

interface AIFileAttachment {
  filename: string;
  mimeType: string;
  content: Buffer | string;
  size: number;
}

type AISessionStatus =
  "active" | "idle" | "processing" | "error" | "terminated";
type AILogType =
  "input" | "output" | "thinking" | "event" | "error" | "metadata";

interface AISessionConfig {
  name: string;
  agentType: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
  workingDirectory?: string;
  /** Autonomy level enforced by OpenCode server permissions + agent selection. */
  permissionMode?: PermissionMode;
  providerConfig?: Record<string, unknown>;
}

interface AISession {
  id: string;
  name: string;
  status: AISessionStatus;
  agentType: string;
  provider: string;
  config: AISessionConfig;
  stats: AIUsageStats;
  createdAt: string;
  updatedAt: string;
}

interface AIContext {
  id: string;
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
}

interface AIResponse {
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  thinkingSteps?: string[];
  durationMs: number;
  metadata?: Record<string, unknown>;
}

interface AIStreamChunk {
  type: "text" | "thinking" | "error" | "done";
  content: string;
  tokensUsed?: number;
}

interface AILog {
  id: string;
  sessionId: string;
  type: AILogType;
  content: string;
  tokenCount?: number;
  model?: string;
  durationMs?: number;
  agentMetadata?: Record<string, unknown>;
  createdAt: string;
}

interface AILogFilter {
  types?: AILogType[];
  startDate?: string;
  endDate?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

interface AIUsageStats {
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
  estimatedCostUsd: number;
  modelBreakdown?: Record<
    string,
    { inputTokens: number; outputTokens: number; requestCount: number }
  >;
}

interface AIAgentProvider {
  readonly name: string;
  createSession(config: AISessionConfig): Promise<AISession>;
  sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse>;
  streamPrompt?(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
    onChunk?: (chunk: AIStreamChunk) => void,
  ): Promise<AIResponse>;
  getSessionLogs(sessionId: string, filter?: AILogFilter): Promise<AILog[]>;
  getUsageStats(sessionId: string): Promise<AIUsageStats>;
  configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void>;
  destroySession(sessionId: string): Promise<void>;
  listSessions(): Promise<AISession[]>;
  getSessionStatus(sessionId: string): Promise<AISessionStatus>;
  healthCheck(): Promise<{ ok: boolean; message?: string }>;
  listModels?(): Promise<AIModelInfo[]>;
  cancelRequest?(sessionId: string): Promise<void>;
  getCapabilities?(): AIProviderCapabilities;
  attachFiles?(sessionId: string, files: AIFileAttachment[]): Promise<void>;
  getMode?(): ProviderMode;
  setMode?(mode: ProviderMode): void;
  getSupportedPermissionModes?(mode?: ProviderMode): PermissionMode[];
  getCliLaunchSpec(): {
    binary: string;
    baseArgs?: string[];
    env?: Record<string, string>;
  } | null;
  sdkOneShot(opts: {
    prompt: string;
    model?: string;
    maxTokens?: number;
    extras?: Record<string, unknown>;
  }): Promise<{ text: string; usage?: unknown }>;
}

// ── Adapter Interface ───────────────────────────────────────────────────

/** Per-call options of an adapter prompt. */
export interface PromptCallOptions {
  /**
   * Aborted when the person cancels the request or the session ends: the
   * call stops OpenCode's run, forwards no more text and rejects with
   * "Request cancelled" (BOFF-36870).
   */
  signal?: AbortSignal;
  /**
   * The VibeControls AI session the turn belongs to: the session a command
   * approval is filed for, so the AI page shows it there (BOFF-36881).
   */
  approvalSessionId?: string;
}

/** Decides one OpenCode permission request of a VibeControls session. */
export type SessionPermissionDecider = (
  ask: PermissionAsk,
  context: ApprovalRequestContext,
) => Promise<PermissionDecision>;

export interface OpenCodeSdkAdapterOptions {
  /**
   * Decides OpenCode's permission requests. Without one every request is
   * refused at once with a note in the reply (BOFF-36881).
   */
  decidePermission?: SessionPermissionDecider;
  /** How long a turn may go without any event before it is stopped. */
  inactivityLimitMs?: number;
  log?: (level: "debug" | "info" | "warn" | "error", message: string) => void;
}

interface ProviderAdapter {
  sendPrompt(
    prompt: string,
    model: string,
    config: AISessionConfig,
    remoteSessionId?: string,
    options?: PromptCallOptions,
  ): Promise<{
    content: string;
    inputTokens: number;
    outputTokens: number;
    remoteSessionId?: string;
    metadata?: Record<string, unknown>;
  }>;
  streamPrompt(
    prompt: string,
    model: string,
    config: AISessionConfig,
    onChunk: (chunk: AIStreamChunk) => void,
    remoteSessionId?: string,
    options?: PromptCallOptions,
  ): Promise<{
    content: string;
    inputTokens: number;
    outputTokens: number;
    remoteSessionId?: string;
    metadata?: Record<string, unknown>;
  }>;
  healthCheck(): Promise<{ ok: boolean; message?: string }>;
  listModels?(): Promise<AIModelInfo[]>;
  cancel?(abortController: AbortController): void;
  createRemoteSession?(config: AISessionConfig): Promise<string>;
  destroyRemoteSession?(
    remoteSessionId: string,
    config?: AISessionConfig,
  ): Promise<void>;
}

// ── Constants ───────────────────────────────────────────────────────────

const PROVIDER_NAME = "opencode";
const CLI_COMMAND = "opencode";
/**
 * Resolve CLI binary path with platform-correct extension.
 * On Windows, Bun.spawn calls CreateProcess directly (no PATHEXT), so a bare
 * name won't find `name.exe`/`name.cmd`. Bun.which searches PATH like the shell.
 */
function platformExeName(base: string): string {
  return process.platform === "win32" ? `${base}.exe` : base;
}

/**
 * The OpenCode the last lookup chose (a supported copy, see findOpenCode),
 * else the first on PATH. Resolved on every use, not once at load: a CLI
 * installed by `/prereqs/install` is found without a restart (BOFF-33913).
 */
function cliBin(): string {
  return (
    selectedOpenCodeBinary() ??
    managedOpenCodeBinary() ??
    resolveCli(CLI_COMMAND) ??
    platformExeName(CLI_COMMAND)
  );
}

/**
 * The binary for `vibe ai run`, which needs an answer at once: the copy the
 * last lookup chose, else the provider's own install (always a supported
 * major, and not on PATH), else whatever `opencode` PATH finds. Right after
 * a plugin (re)load no lookup has run yet, so the own install must not be
 * skipped for an OpenCode 2 that comes first on PATH (BOFF-36871).
 */
export function launchBinary(host: VendorCliEnv = hostEnv()): string {
  return selectedOpenCodeBinary() ?? managedOpenCodeBinary(host) ?? CLI_COMMAND;
}

const DISPLAY_NAME = "OpenCode";
/**
 * No model chosen (empty, `default` or this label; see
 * normalizeRequestedModel): OpenCode uses its own configured default, which
 * works without any account on its free models (BOFF-33913). Reported as this
 * label in stats.
 */
const DEFAULT_MODEL_LABEL = "opencode-default";
const DEFAULT_PORT = 3100;
const API_PREFIX = `/api/ai-${PROVIDER_NAME}`;
const SUPPORTED_MODES: ProviderMode[] = ["sdk", "cli"];
/**
 * The OpenCode major this provider supports (see opencode-cli.ts): OpenCode 2
 * has a new, still experimental server API, so the provider installs and
 * uses 1.x next to it (BOFF-36871).
 */
export { SUPPORTED_OPENCODE_MAJOR };
const CLI_NPM_SPEC = OPENCODE_NPM_SPEC;

/** How long the event stream may take to open before a reply is sent. */
const EVENT_STREAM_OPEN_TIMEOUT_MS = 5_000;
/** How long the server may take to confirm that it stopped a run. */
const REMOTE_ABORT_TIMEOUT_MS = 5_000;
/** How long the server may take to take a permission answer. */
const PERMISSION_REPLY_TIMEOUT_MS = 10_000;
/**
 * A turn from which OpenCode sends no event for this long (time spent
 * waiting for the person's approval does not count) is stopped with a
 * message, instead of waiting without an end (BOFF-36881). Generous, since a
 * long shell command sends nothing while it runs.
 */
const TURN_INACTIVITY_LIMIT_MS = 10 * 60_000;
const INACTIVITY_CHECK_MS = 5_000;

/** The error of a turn that was stopped because OpenCode went silent. */
function turnStalled(limitMs: number): Error {
  const minutes = Math.max(1, Math.round(limitMs / 60_000));
  return new Error(
    `OpenCode sent nothing for ${minutes} minute${minutes === 1 ? "" : "s"}, so the reply was stopped. Send the prompt again; if this keeps happening, run \`vibe ai check\` to see whether OpenCode is ready.`,
  );
}

/** Bun ends a request that receives nothing for this long. */
const BUN_FETCH_IDLE_LIMIT_MS = 5 * 60_000;

/** Whether `err` is the idle limit of a request ("The operation timed out."). */
function isIdleTimeout(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.message === "The operation timed out.")
  );
}

/** One event of the server's stream, or null for broken JSON. */
function parseEvent(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The error of a cancelled request, the same text the other providers use
 * (BOFF-36870).
 */
function requestCancelled(): Error {
  return new Error("Request cancelled");
}

/** How long a read of OpenCode's model list is reused. */
const MODEL_CATALOG_TTL_MS = 30_000;

/** The OpenCode server message response: `{ info: {...}, parts: [...] }`. */
interface OpenCodeMessageResponse {
  info?: {
    id?: string;
    modelID?: string;
    tokens?: { input?: number; output?: number };
    /** Set when the model call failed (expired key, no provider, ...). */
    error?: {
      name?: string;
      message?: string;
      data?: { message?: string };
    };
  };
  parts?: Array<{ type?: string; text?: string }>;
}

/**
 * The model to report for a reply: the one asked for, else the one OpenCode
 * says it used, else a label for "OpenCode's default".
 */
export function reportedModel(
  requested: string,
  metadata: Record<string, unknown> | undefined,
): string {
  if (requested) return requested;
  const used = metadata?.["model"];
  return typeof used === "string" && used ? used : DEFAULT_MODEL_LABEL;
}

/**
 * Major version of the OpenCode the provider runs. Version checks are cached
 * per binary until it changes, so this is cheap on every config check.
 */
export async function opencodeCliMajor(
  host: VendorCliEnv = hostEnv(),
): Promise<number | null> {
  return (await findOpenCode(host)).selected?.major ?? null;
}

/**
 * The error OpenCode attached to an assistant message, as a sentence the
 * user can act on, or null. OpenCode answers HTTP 200 with an empty reply
 * and `info.error` when the model call fails; that used to reach the user as
 * an empty answer (BOFF-33913).
 */
export function messageError(data: OpenCodeMessageResponse): string | null {
  const err = data.info?.error;
  if (!err) return null;
  const detail =
    err.data?.message ?? err.message ?? err.name ?? "unknown error";
  return `OpenCode could not answer: ${detail}. Check the model and its sign-in with \`opencode auth login\`, or pick another model.`;
}

/** Concatenate the text parts of an OpenCode assistant message. */
function extractMessageText(data: OpenCodeMessageResponse): string {
  return (data.parts ?? [])
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text ?? "")
    .join("")
    .trim();
}

/**
 * Validate and normalize a permission mode for OpenCode (BOFF-25846).
 * Defaults to `"acceptEdits"` when omitted; throws for any unsupported value
 * so callers can never silently downgrade `"plan"` or pass bogus modes.
 */
export function normalizePermissionMode(
  mode: PermissionMode | undefined,
): PermissionMode {
  if (mode === undefined) return "acceptEdits";
  if ((SUPPORTED_PERMISSION_MODES as readonly string[]).includes(mode)) {
    return mode;
  }
  throw new Error(
    `OpenCode does not support permissionMode '${String(mode)}'. Supported modes: ${SUPPORTED_PERMISSION_MODES.join(", ")}.`,
  );
}

/**
 * Build OpenCode server environment overrides (`OPENCODE_PERMISSION` and
 * `OPENCODE_CONFIG_CONTENT`) enforcing the requested autonomy level.
 *
 * Covers both OpenCode v1 (`permission` / `agent.plan.permission`) and v2
 * (`permissions` array) schemas so `plan` strictly denies file edits, writes,
 * patches, and shell execution.
 */
export function buildPermissionEnv(
  mode: PermissionMode | undefined,
  cliMajor: number | null = null,
): Record<string, string> {
  const effective = normalizePermissionMode(mode);
  // OpenCode 1.x refuses the whole config when it contains the v2
  // `permissions` array ("V2 permissions are not supported by OpenCode V1"),
  // so the v2 rules are only sent to 2.x or an unknown version.
  const v2 = cliMajor === null || cliMajor >= 2;
  const withV2 = <T extends Record<string, unknown>>(
    v1: T,
    v2Perms: unknown[],
  ): Record<string, unknown> => (v2 ? { ...v1, permissions: v2Perms } : v1);

  if (effective === "plan") {
    const v1Perm = {
      edit: "deny",
      write: "deny",
      patch: "deny",
      bash: "deny",
    };
    const v2Perms = [
      { action: "edit", resource: "*", effect: "deny" },
      { action: "write", resource: "*", effect: "deny" },
      { action: "patch", resource: "*", effect: "deny" },
      { action: "bash", resource: "*", effect: "deny" },
    ];
    return {
      OPENCODE_PERMISSION: JSON.stringify(v1Perm),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        ...withV2({ permission: v1Perm }, v2Perms),
        agent: {
          plan: withV2({ permission: v1Perm }, v2Perms),
        },
      }),
    };
  }

  if (effective === "fullAuto") {
    const v1Perm = {
      "*": "allow",
      edit: "allow",
      write: "allow",
      patch: "allow",
      bash: "allow",
    };
    const v2Perms = [{ action: "*", resource: "*", effect: "allow" }];
    return {
      OPENCODE_PERMISSION: JSON.stringify(v1Perm),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(
        withV2({ permission: v1Perm }, v2Perms),
      ),
    };
  }

  // acceptEdits (default): allow file edits, ask before shell commands.
  //
  // OpenCode waits for an answer to every "ask" (BOFF-36881). The provider
  // answers each one (see PermissionRelay): it asks the person through the
  // workspace's command approvals and refuses the command when nobody can
  // answer, so a turn never waits without an end.
  const v1Perm = {
    edit: "allow",
    write: "allow",
    patch: "allow",
    bash: "ask",
  };
  const v2Perms = [
    { action: "edit", resource: "*", effect: "allow" },
    { action: "write", resource: "*", effect: "allow" },
    { action: "patch", resource: "*", effect: "allow" },
    { action: "bash", resource: "*", effect: "ask" },
  ];
  return {
    OPENCODE_PERMISSION: JSON.stringify(v1Perm),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(
      withV2({ permission: v1Perm }, v2Perms),
    ),
  };
}

/**
 * Per-message agent & tool restriction fields sent to OpenCode's
 * `POST /session/{id}/message` endpoint (defense-in-depth alongside server
 * `OPENCODE_PERMISSION` / `OPENCODE_CONFIG_CONTENT`).
 */
export function buildMessagePermissionPayload(
  mode: PermissionMode | undefined,
): {
  agent: "plan" | "build";
  tools?: Record<string, boolean>;
} {
  const effective = normalizePermissionMode(mode);
  if (effective === "plan") {
    return {
      agent: "plan",
      tools: {
        write: false,
        edit: false,
        patch: false,
        bash: false,
      },
    };
  }
  return { agent: "build" };
}

// ── Session working directory (BOFF-25846) ──────────────────────────────

/**
 * The folder a session works in. One managed `opencode serve` serves every
 * session of the agent, and OpenCode picks the project of a request from its
 * `directory` query parameter (falling back to the folder the server was
 * started in, the agent's home). Without it, a session whose working folder is
 * /home/me/project would read and write files in the agent's home instead.
 *
 * Returns undefined when the session has no working folder, so OpenCode keeps
 * its own default. Throws a clear error when the folder is not usable, before
 * any file is touched.
 */
export function resolveSessionDirectory(
  workingDirectory: string | undefined,
  stat: (path: string) => { isDirectory(): boolean } = statSync,
  options: { externalServer?: boolean } = {},
): string | undefined {
  const raw = workingDirectory?.trim();
  if (!raw) return undefined;
  if (!isAbsolute(raw)) {
    throw new Error(
      `The session's working folder "${raw}" is not an absolute path. Pick a full path (for example /home/me/project) in the session settings.`,
    );
  }
  const dir = resolve(raw);
  // OPENCODE_URL can point at an OpenCode server on another machine or in a
  // container: the folder lives there, not on this agent, so that server
  // checks it itself and answers with its own error.
  const externalServer =
    options.externalServer ?? Boolean(process.env["OPENCODE_URL"]?.trim());
  if (externalServer) return dir;
  let isDir: boolean;
  try {
    isDir = stat(dir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new Error(
      `The session's working folder ${dir} does not exist on this agent. Create it, or pick another folder in the session settings, then send the prompt again.`,
    );
  }
  return dir;
}

/** Adds the session's working folder to an OpenCode server URL (BOFF-25846). */
export function withSessionDirectory(
  url: string,
  directory: string | undefined,
): string {
  if (!directory) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}directory=${encodeURIComponent(directory)}`;
}

// ── SDK Adapter (HTTP API) ──────────────────────────────────────────────

export class OpenCodeSdkAdapter implements ProviderAdapter {
  private readonly resolveBaseUrl: (
    permissionMode?: PermissionMode,
  ) => Promise<string>;

  /**
   * Takes an async resolver so the managed `opencode serve` is started lazily
   * on first use (and an explicit OPENCODE_URL still wins). Each request
   * resolves the live base URL with the session's permissionMode before calling
   * the server.
   */
  private catalogCache: {
    baseUrl: string;
    at: number;
    catalog: OpenCodeModelCatalog;
  } | null = null;

  /**
   * Which forwarded provider keys are set on the agent, so a failed prompt
   * can name the key to set (see `describePromptFailure`).
   */
  private readonly resolveKeysSet:
    (() => Promise<ReadonlySet<string> | null>) | undefined;

  /**
   * Base URL for calls that do not depend on a permission mode (model list,
   * health check, session delete). It reuses the managed server that is
   * already running, whatever mode it was started for, so a read never
   * restarts the server under a prompt of another session (BOFF-35901).
   */
  private readonly resolveReadBaseUrl: () => Promise<string>;

  /** Decides OpenCode's permission requests (BOFF-36881), see runTurn. */
  private readonly permissionDecider: SessionPermissionDecider | undefined;
  private readonly inactivityLimitMs: number;
  private readonly logFn: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
  ) => void;

  /** Stops of OpenCode runs still on their way, by OpenCode session. */
  private readonly stopsInFlight = new Map<string, Promise<void>>();

  constructor(
    resolveBaseUrl: (permissionMode?: PermissionMode) => Promise<string>,
    resolveKeysSet?: () => Promise<ReadonlySet<string> | null>,
    resolveReadBaseUrl?: () => Promise<string>,
    options: OpenCodeSdkAdapterOptions = {},
  ) {
    this.resolveBaseUrl = resolveBaseUrl;
    this.resolveKeysSet = resolveKeysSet;
    this.resolveReadBaseUrl = resolveReadBaseUrl ?? (() => resolveBaseUrl());
    this.permissionDecider = options.decidePermission;
    this.inactivityLimitMs =
      options.inactivityLimitMs ?? TURN_INACTIVITY_LIMIT_MS;
    this.logFn = options.log ?? (() => {});
  }

  private log(
    level: "debug" | "info" | "warn" | "error",
    message: string,
  ): void {
    this.logFn(level, message);
  }

  /**
   * The models OpenCode can use now (providers with a key or sign-in, plus
   * its free models) from its server's `GET /config/providers`, reused for
   * 30 s per server (BOFF-35901).
   */
  async modelCatalog(
    baseUrl?: string,
    options: { refresh?: boolean } = {},
  ): Promise<OpenCodeModelCatalog> {
    const url = baseUrl ?? (await this.resolveReadBaseUrl());
    const cached = this.catalogCache;
    if (
      !options.refresh &&
      cached &&
      cached.baseUrl === url &&
      Date.now() - cached.at < MODEL_CATALOG_TTL_MS
    ) {
      return cached.catalog;
    }
    const res = await fetch(`${url}/config/providers`, {
      method: "GET",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(
        `OpenCode did not list its models (HTTP ${res.status}). Run \`vibe ai check\` to see whether OpenCode is ready.`,
      );
    }
    const catalog = parseModelCatalog(
      (await res.json()) as OpenCodeProvidersResponse,
    );
    this.catalogCache = { baseUrl: url, at: Date.now(), catalog };
    return catalog;
  }

  async listModels(): Promise<AIModelInfo[]> {
    return catalogToModelInfos(await this.modelCatalog(), PROVIDER_NAME);
  }

  async createRemoteSession(config: AISessionConfig): Promise<string> {
    const mode = normalizePermissionMode(config.permissionMode);
    const directory = resolveSessionDirectory(config.workingDirectory);
    const baseUrl = await this.resolveBaseUrl(mode);
    // OpenCode server: POST /session creates a session and returns { id, ... }.
    // The directory parameter binds it to the session's working folder.
    const res = await fetch(
      withSessionDirectory(`${baseUrl}/session`, directory),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
    );

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(
        `OpenCode session creation failed (${res.status}): ${errText}`,
      );
    }

    const data = (await res.json()) as { id: string };
    return data.id;
  }

  async destroyRemoteSession(
    remoteSessionId: string,
    config?: AISessionConfig,
  ): Promise<void> {
    try {
      const directory = resolveSessionDirectory(config?.workingDirectory);
      const baseUrl = await this.resolveReadBaseUrl();
      await fetch(
        withSessionDirectory(
          `${baseUrl}/session/${remoteSessionId}`,
          directory,
        ),
        { method: "DELETE" },
      );
    } catch {
      // Best-effort cleanup
    }
  }

  async sendPrompt(
    prompt: string,
    model: string,
    config: AISessionConfig,
    remoteSessionId?: string,
    options: PromptCallOptions = {},
  ): Promise<{
    content: string;
    inputTokens: number;
    outputTokens: number;
    remoteSessionId?: string;
    metadata?: Record<string, unknown>;
  }> {
    return this.runTurn(prompt, model, config, remoteSessionId, options, null);
  }

  /**
   * One turn: the message request, with the server's event stream open for
   * the live text (when `onChunk` is given, BOFF-36870) and for OpenCode's
   * permission requests, which are answered while the turn runs
   * (BOFF-36881). Cancel stops the turn and OpenCode's run; a turn from
   * which OpenCode sends nothing for TURN_INACTIVITY_LIMIT_MS is stopped
   * with a message instead of hanging.
   */
  private async runTurn(
    prompt: string,
    model: string,
    config: AISessionConfig,
    remoteSessionId: string | undefined,
    options: PromptCallOptions,
    onChunk: ((chunk: AIStreamChunk) => void) | null,
  ): Promise<{
    content: string;
    inputTokens: number;
    outputTokens: number;
    remoteSessionId?: string;
    metadata?: Record<string, unknown>;
  }> {
    const sessionId = remoteSessionId;
    if (!sessionId) {
      throw new Error("Remote session ID is required for SDK mode");
    }
    const { signal } = options;
    if (signal?.aborted) throw requestCancelled();

    const effectiveMode = normalizePermissionMode(config.permissionMode);
    const directory = resolveSessionDirectory(config.workingDirectory);
    const baseUrl = await this.resolveBaseUrl(effectiveMode);
    // A stop of the previous run that is still on its way would end this
    // run too, so the new prompt goes out after it.
    await this.stopsInFlight.get(sessionId);
    if (signal?.aborted) throw requestCancelled();

    // Stops the message request: a cancel, or a turn that went silent.
    const run = new AbortController();
    let stalled = false;
    let stopping: Promise<void> | null = null;
    const stop = (): void => {
      if (run.signal.aborted) return;
      run.abort();
      // OpenCode keeps writing a reply whose request was closed, so its run
      // is stopped as well (BOFF-36870).
      stopping = this.abortRemoteSession(baseUrl, sessionId, directory);
    };

    const forwarder = onChunk
      ? new TrimmedTextForwarder((piece) =>
          onChunk({ type: "text", content: piece }),
        )
      : null;
    let events: { close: () => void } | null = null;
    const closeEvents = (): void => {
      const open = events;
      events = null;
      open?.close();
    };
    // After a cancel no text is forwarded, also none already on its way.
    const onCancel = (): void => {
      closeEvents();
      stop();
    };
    signal?.addEventListener("abort", onCancel, { once: true });

    const turn = forwarder
      ? new OpenCodeTurnText(sessionId, (piece) => {
          if (events && !run.signal.aborted) forwarder.push(piece);
        })
      : null;
    let lastActivity = Date.now();
    const relay = new PermissionRelay(
      sessionId,
      (ask, settledElsewhere) =>
        this.decidePermission(
          ask,
          config,
          options,
          AbortSignal.any([run.signal, settledElsewhere]),
        ),
      (ask, decision) =>
        this.replyToPermission(baseUrl, directory, ask, decision),
      () => {
        lastActivity = Date.now();
      },
      (message) => this.log("warn", message),
    );
    let watchdog: ReturnType<typeof setInterval> | null = null;

    let result: Awaited<ReturnType<OpenCodeSdkAdapter["postMessage"]>>;
    try {
      events = await this.openEventStream(baseUrl, directory, (json) => {
        turn?.handle(json);
        const event = parseEvent(json);
        if (event) relay.handle(event);
      });
      if (signal?.aborted) throw requestCancelled();
      if (events) {
        watchdog = setInterval(
          () => {
            if (relay.waiting) {
              lastActivity = Date.now();
              return;
            }
            if (Date.now() - lastActivity >= this.inactivityLimitMs) {
              stalled = true;
              stop();
            }
          },
          Math.min(INACTIVITY_CHECK_MS, this.inactivityLimitMs),
        );
      }
      result = await this.postMessage(
        baseUrl,
        sessionId,
        directory,
        prompt,
        model,
        effectiveMode,
        run.signal,
        // With the event stream open the turn has its own limit (above);
        // without it Bun's idle limit (five minutes) stays.
        events !== null,
      );
      if (run.signal.aborted) throw requestCancelled();
      // Answers still being sent belong to this turn.
      await relay.settled();
      // A cancel while they settled still wins over the finished reply.
      if (run.signal.aborted) throw requestCancelled();
    } catch (err) {
      if (!run.signal.aborted && !signal?.aborted) {
        if (!isIdleTimeout(err)) {
          // A failed turn ends here: approvals still pending must not start
          // a command after it, and OpenCode's run stops with it.
          stop();
          await stopping;
          throw err;
        }
        // Without the event stream Bun's idle limit ended the request: stop
        // OpenCode's run too and say what happened, not only "The operation
        // timed out." (BOFF-36881).
        stop();
        await stopping;
        throw turnStalled(BUN_FETCH_IDLE_LIMIT_MS);
      }
      // Report the stop once OpenCode confirmed it (or gave up), so the next
      // prompt does not find the old run still writing.
      await stopping;
      if (stalled && !signal?.aborted)
        throw turnStalled(this.inactivityLimitMs);
      throw requestCancelled();
    } finally {
      if (watchdog) clearInterval(watchdog);
      signal?.removeEventListener("abort", onCancel);
      // Late events after the answer are not shown; the answer below is.
      closeEvents();
    }

    const messageId = result.metadata?.["messageId"];
    const replyText = turn
      ? turn.replyText(
          typeof messageId === "string" ? messageId : undefined,
          result.content,
        )
      : result.content;
    // A command refused without the person's decision is named at the end
    // of the reply, with what to do (BOFF-36881).
    const content = withRefusalNotes(replyText, relay.refusalNotes);
    if (forwarder && onChunk) {
      // Sends what the reply has beyond the streamed text, so the pieces add
      // up to the reply that is returned and saved.
      forwarder.finish(content);
      onChunk({ type: "done", content: "" });
    }
    return {
      ...result,
      content,
      outputTokens:
        content === result.content
          ? result.outputTokens
          : Math.max(result.outputTokens, Math.ceil(content.length / 4)),
    };
  }

  /**
   * The answer to one OpenCode permission request: the provider's decider
   * (the person, through the workspace's approvals), else a refusal with a
   * note, because an unanswered request would stop the turn for good.
   */
  private async decidePermission(
    ask: PermissionAsk,
    config: AISessionConfig,
    options: PromptCallOptions,
    signal: AbortSignal,
  ): Promise<PermissionDecision> {
    if (this.permissionDecider && options.approvalSessionId) {
      return this.permissionDecider(ask, {
        sessionId: options.approvalSessionId,
        ...(config.workingDirectory
          ? { workingDirectory: config.workingDirectory }
          : {}),
        signal,
      });
    }
    return {
      reply: "reject",
      message:
        "The command was not run: nobody can approve commands for this session. Do not retry it; tell the user what you wanted to run.",
      note: refusalNote(ask, "nobody can approve commands for this session"),
    };
  }

  /**
   * Sends a decision to OpenCode: `POST /permission/{id}/reply` (1.x), the
   * older `POST /session/{id}/permissions/{id}` when that route is missing,
   * and the OpenCode 2 route for v2 requests.
   */
  private async replyToPermission(
    baseUrl: string,
    directory: string | undefined,
    ask: PermissionAsk,
    decision: PermissionDecision,
  ): Promise<void> {
    const post = (path: string, body: Record<string, unknown>) =>
      fetch(withSessionDirectory(`${baseUrl}${path}`, directory), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(PERMISSION_REPLY_TIMEOUT_MS),
      });
    const id = encodeURIComponent(ask.id);
    const session = encodeURIComponent(ask.sessionId);
    if (ask.api === "v2") {
      const res = await post(`/api/session/${session}/permission/${id}/reply`, {
        reply: decision.reply,
        ...(decision.message ? { message: decision.message } : {}),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return;
    }
    const res = await post(`/permission/${id}/reply`, {
      reply: decision.reply,
      ...(decision.message ? { message: decision.message } : {}),
    });
    if (res.ok) return;
    if (res.status !== 404) throw new Error(`HTTP ${res.status}`);
    const old = await post(`/session/${session}/permissions/${id}`, {
      response: decision.reply,
    });
    if (!old.ok) throw new Error(`HTTP ${old.status}`);
  }

  /**
   * Ask the OpenCode server to stop the session's run (`POST
   * /session/{id}/abort`). Best effort: the request is already cancelled on
   * our side, so a failure here changes nothing for the person.
   */
  private abortRemoteSession(
    baseUrl: string,
    sessionId: string,
    directory: string | undefined,
  ): Promise<void> {
    const stop = this.sendRemoteAbort(baseUrl, sessionId, directory).finally(
      () => {
        if (this.stopsInFlight.get(sessionId) === stop) {
          this.stopsInFlight.delete(sessionId);
        }
      },
    );
    this.stopsInFlight.set(sessionId, stop);
    return stop;
  }

  private async sendRemoteAbort(
    baseUrl: string,
    sessionId: string,
    directory: string | undefined,
  ): Promise<void> {
    try {
      await fetch(
        withSessionDirectory(
          `${baseUrl}/session/${sessionId}/abort`,
          directory,
        ),
        {
          method: "POST",
          signal: AbortSignal.timeout(REMOTE_ABORT_TIMEOUT_MS),
        },
      );
    } catch {
      // Best effort, see above.
    }
  }

  private async postMessage(
    baseUrl: string,
    sessionId: string,
    directory: string | undefined,
    prompt: string,
    model: string,
    effectiveMode: PermissionMode,
    signal: AbortSignal | undefined,
    noIdleTimeout = false,
  ): Promise<{
    content: string;
    inputTokens: number;
    outputTokens: number;
    remoteSessionId?: string;
    metadata?: Record<string, unknown>;
  }> {
    const permPayload = buildMessagePermissionPayload(effectiveMode);
    let requestedModel = normalizeRequestedModel(model);
    if (!requestedModel) {
      // No model chosen: send the default the model picker shows, which is a
      // chat model OpenCode can use, rather than leave the choice to OpenCode,
      // whose first-listed model can be an image model (BOFF-25808).
      const catalog = await this.modelCatalog(baseUrl).catch(() => null);
      if (catalog?.defaultModel) requestedModel = catalog.defaultModel;
    }
    // OpenCode server: POST /session/{id}/message runs the prompt to completion
    // and returns { info: {...usage...}, parts: [{type:"text",text}, ...] }.
    const res = await fetch(
      withSessionDirectory(
        `${baseUrl}/session/${sessionId}/message`,
        directory,
      ),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parts: [{ type: "text", text: prompt }],
          ...(requestedModel
            ? { model: splitOpenCodeModel(requestedModel) }
            : {}),
          ...permPayload,
        }),
        ...(signal ? { signal } : {}),
        // Bun-specific: no idle limit while the turn watches the event
        // stream itself; a person may take minutes to approve a command.
        ...(noIdleTimeout ? { timeout: false } : {}),
      },
    );

    if (!res.ok) {
      const errText = await res.text();
      // OpenCode answers a model it cannot use with HTTP 500 "UnknownError"
      // and keeps the reason in its own log; compare the model with the list
      // of usable ones to name the cause and the next step (BOFF-35901).
      const catalog = await this.modelCatalog(baseUrl, { refresh: true }).catch(
        () => null,
      );
      const keysSet = this.resolveKeysSet
        ? await this.resolveKeysSet().catch(() => undefined)
        : undefined;
      throw new Error(
        describePromptFailure({
          status: res.status,
          body: errText,
          model: requestedModel,
          catalog,
          ...(keysSet !== undefined ? { keysSet } : {}),
        }),
      );
    }

    const data = (await res.json()) as OpenCodeMessageResponse;
    // The run was stopped because the request was cancelled: whatever
    // OpenCode answered is not the reply (BOFF-36870).
    if (signal?.aborted) throw requestCancelled();
    const content = extractMessageText(data);
    const failure = messageError(data);
    if (failure && !content) throw new Error(failure);
    const inputTokens =
      data.info?.tokens?.input ?? Math.ceil(prompt.length / 4);
    const outputTokens =
      data.info?.tokens?.output ?? Math.ceil(content.length / 4);

    return {
      content,
      inputTokens,
      outputTokens,
      remoteSessionId: sessionId,
      metadata: {
        mode: "sdk",
        provider: PROVIDER_NAME,
        model: data.info?.modelID,
        ...(data.info?.id ? { messageId: data.info.id } : {}),
      },
    };
  }

  async streamPrompt(
    prompt: string,
    model: string,
    config: AISessionConfig,
    onChunk: (chunk: AIStreamChunk) => void,
    remoteSessionId?: string,
    options: PromptCallOptions = {},
  ): Promise<{
    content: string;
    inputTokens: number;
    outputTokens: number;
    remoteSessionId?: string;
    metadata?: Record<string, unknown>;
  }> {
    // The message endpoint answers only when the reply is complete, so the
    // text is read from the server's event stream while it runs
    // (BOFF-36870). Without the event stream the reply arrives in one piece,
    // as before.
    return this.runTurn(
      prompt,
      model,
      config,
      remoteSessionId,
      options,
      onChunk,
    );
  }

  /**
   * Subscribe to the server's event stream and pass each event's JSON on.
   * Resolves once the stream is open (so no early text is missed), or null
   * when it cannot be opened within a few seconds.
   */
  private async openEventStream(
    baseUrl: string,
    directory: string | undefined,
    onEvent: (json: string) => void,
  ): Promise<{ close: () => void } | null> {
    const controller = new AbortController();
    const close = (): void => controller.abort();
    const opened = setTimeout(close, EVENT_STREAM_OPEN_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(withSessionDirectory(`${baseUrl}/event`, directory), {
        headers: { Accept: "text/event-stream" },
        signal: controller.signal,
      });
    } catch {
      clearTimeout(opened);
      return null;
    }
    clearTimeout(opened);
    if (!res.ok || !res.body) {
      close();
      return null;
    }
    const parser = new SseParser();
    const reader = res.body.getReader();
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || controller.signal.aborted) break;
          for (const json of parser.push(value)) onEvent(json);
        }
      } catch {
        // Closed by us, or the stream broke: the final answer still comes.
      }
    })();
    return { close };
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    let baseUrl = "";
    try {
      baseUrl = await this.resolveReadBaseUrl();
      const res = await fetch(`${baseUrl}/api/health`, {
        method: "GET",
        signal: AbortSignal.timeout(5000),
      });

      if (res.ok) {
        return {
          ok: true,
          message: `${DISPLAY_NAME} HTTP API reachable at ${baseUrl} (mode: sdk)`,
        };
      }
      return {
        ok: false,
        message: `${DISPLAY_NAME} API returned ${res.status}`,
      };
    } catch {
      return {
        ok: false,
        message: `${DISPLAY_NAME} API not reachable${baseUrl ? ` at ${baseUrl}` : ""}`,
      };
    }
  }

  cancel(_abortController: AbortController): void {
    _abortController.abort();
  }
}

// ── Managed Session ─────────────────────────────────────────────────────

interface ManagedSession {
  id: string;
  config: AISessionConfig;
  status: AISessionStatus;
  stats: AIUsageStats;
  files: AIFileAttachment[];
  remoteSessionId: string | null;
  abortController: AbortController | null;
  createdAt: string;
  updatedAt: string;
}

// ── Managed Server ──────────────────────────────────────────────────────

function sanitizePathSegment(value: string): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "default";
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/**
 * Compute a stable fingerprint of the resolved provider configuration so
 * managed server reuse is strictly bound to the active credentials and data home.
 */
export function computeEnvFingerprint(env: Record<string, string>): string {
  const relevantEntries = Object.entries(env)
    .filter(
      ([k]) =>
        k === "XDG_DATA_HOME" ||
        k.endsWith("_API_KEY") ||
        k.startsWith("OPENCODE_"),
    )
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256")
    .update(JSON.stringify(relevantEntries))
    .digest("hex");
}

function tryBindLoopbackPort(port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", () => {
      resolve(null);
    });
    srv.listen(port, "127.0.0.1", () => {
      const addr = srv.address();
      const boundPort = addr && typeof addr === "object" ? addr.port : null;
      srv.close(() => resolve(boundPort));
    });
  });
}

async function allocateAvailablePort(preferredPort?: number): Promise<number> {
  if (preferredPort !== undefined) {
    const preferred = await tryBindLoopbackPort(preferredPort);
    if (preferred !== null) return preferred;
  }
  const ephemeral = await tryBindLoopbackPort(0);
  if (ephemeral !== null) return ephemeral;
  throw new Error(
    "Failed to allocate an available localhost port for OpenCode server",
  );
}

/**
 * How long a managed `opencode serve` gets to exit after SIGTERM before it is
 * killed (BOFF-36977).
 */
export const SERVER_KILL_GRACE_MS = 1500;

/** The parts of a spawned server process that stopping it needs. */
interface ServerProcess {
  pid?: number;
  exitCode: number | null;
  kill: (signal?: NodeJS.Signals | number) => void;
  exited?: Promise<unknown>;
}

/**
 * Managed servers that may still be running, so that they are killed when the
 * agent process exits even if no plugin shutdown ran (BOFF-36977).
 */
const liveServers = new Set<ServerProcess>();
let exitHookInstalled = false;

/**
 * Send `signal` to a managed server. On POSIX the server runs in its own
 * process group (it is spawned detached), so the whole group gets the signal:
 * `opencode serve` can run children (a language server, git), and OpenCode
 * launchers may start the real binary as a child. Falls back to the process
 * itself when the group cannot be signalled.
 */
function signalServer(proc: ServerProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof proc.pid === "number") {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      /* no such group (already gone, or not detached): try the process */
    }
  }
  try {
    proc.kill(signal);
  } catch {
    /* best effort */
  }
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // `exit` handlers must be synchronous: SIGKILL cannot be ignored, so
  // nothing the agent started outlives it, whatever path it exits by.
  process.on("exit", () => {
    for (const proc of liveServers) {
      if (proc.exitCode === null) signalServer(proc, "SIGKILL");
    }
    liveServers.clear();
  });
}

/**
 * Stop a managed server: SIGTERM, then SIGKILL after `graceMs` if it is still
 * running. `opencode serve` has been seen to ignore SIGTERM, and was then left
 * running on its port (parent pid 1) after `vibe stop` (BOFF-36977).
 */
export function stopServerProcess(
  proc: ServerProcess,
  graceMs: number = SERVER_KILL_GRACE_MS,
): void {
  if (proc.exitCode !== null) {
    liveServers.delete(proc);
    return;
  }
  signalServer(proc, "SIGTERM");
  const timer = setTimeout(() => {
    if (proc.exitCode === null) signalServer(proc, "SIGKILL");
    liveServers.delete(proc);
  }, graceMs);
  // The timer alone never keeps the agent alive; the exit hook covers an
  // agent that exits before it fires.
  (timer as { unref?: () => void }).unref?.();
  void Promise.resolve(proc.exited)
    .catch(() => {})
    .then(() => {
      if (proc.exitCode !== null) {
        clearTimeout(timer);
        liveServers.delete(proc);
      }
    });
}

export interface OpenCodeServerManagerOptions {
  spawnFn?: typeof Bun.spawn;
  healthCheckFn?: (baseUrl: string) => Promise<boolean>;
  allocatePortFn?: (preferredPort?: number) => Promise<number>;
  sleepFn?: (ms: number) => Promise<void>;
  maxHealthAttempts?: number;
}

/**
 * Owns a single long-lived `opencode serve` process. OpenCode is a server-first
 * harness: its HTTP API returns clean, structured assistant messages, whereas
 * a one-shot `opencode run` against a pipe intermittently drops its answer. We
 * therefore route every request through a managed server bound to the current
 * agent's resolved provider configuration (an explicit OPENCODE_URL operator
 * override still wins).
 */
export class OpenCodeServerManager {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private baseUrl: string | null = null;
  private runningEnvFingerprint: string | null = null;
  private starting: Promise<string> | null = null;
  private startingFingerprint: string | null = null;
  private shutdownGeneration = 0;
  /**
   * Set by close() when the plugin shuts down: no server is started after it
   * (BOFF-36977). Ending the open sessions during shutdown asked for a server
   * to delete their remote sessions and started a new one, which was left
   * running with parent pid 1 after the agent exited.
   */
  private closed = false;
  private readonly spawnFn: typeof Bun.spawn;
  private readonly healthCheckFn: (baseUrl: string) => Promise<boolean>;
  private readonly allocatePortFn: (preferredPort?: number) => Promise<number>;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly maxHealthAttempts: number;

  constructor(options: OpenCodeServerManagerOptions = {}) {
    this.spawnFn = options.spawnFn ?? Bun.spawn.bind(Bun);
    this.healthCheckFn =
      options.healthCheckFn ?? ((url) => this.defaultHealthy(url));
    this.allocatePortFn = options.allocatePortFn ?? allocateAvailablePort;
    this.sleepFn = options.sleepFn ?? ((ms) => Bun.sleep(ms));
    this.maxHealthAttempts = options.maxHealthAttempts ?? 60;
  }

  private async stopManagedProcessAndWait(): Promise<void> {
    const oldProc = this.proc;
    this.shutdown();
    if (oldProc && oldProc.exitCode === null && "exited" in oldProc) {
      await Promise.race([
        Promise.resolve(oldProc.exited).catch(() => {}),
        this.sleepFn(2000),
      ]);
    }
  }

  async ensure(
    resolveEnv: () => Promise<Record<string, string>>,
    log: (level: "info" | "error" | "debug", msg: string) => void,
  ): Promise<string> {
    const external = process.env["OPENCODE_URL"]?.trim();
    if (external) return external;
    if (this.closed) {
      throw new Error("OpenCode server manager is closed (plugin shut down)");
    }

    const generation = this.shutdownGeneration;

    // Resolve provider configuration BEFORE deciding whether to reuse or spawn
    // a server so a second agent process never sends requests to another
    // instance's server before checking its own credentials and data home.
    const env = await resolveEnv();
    if (this.shutdownGeneration !== generation) {
      throw new Error("OpenCode server manager was shut down");
    }
    const envFingerprint = computeEnvFingerprint(env);

    if (this.baseUrl && this.proc && this.proc.exitCode === null) {
      if (this.runningEnvFingerprint === envFingerprint) {
        return this.baseUrl;
      }
      log(
        "info",
        "OpenCode provider configuration changed; restarting managed server",
      );
      await this.stopManagedProcessAndWait();
    }

    if (this.starting) {
      if (this.startingFingerprint === envFingerprint) {
        return this.starting;
      }
      await this.starting.catch(() => {});
      if (this.shutdownGeneration !== generation) {
        throw new Error("OpenCode server manager was shut down");
      }
      if (
        this.baseUrl &&
        this.proc &&
        this.proc.exitCode === null &&
        this.runningEnvFingerprint === envFingerprint
      ) {
        return this.baseUrl;
      }
      await this.stopManagedProcessAndWait();
    }

    const startGen = this.shutdownGeneration;
    this.startingFingerprint = envFingerprint;
    this.starting = this.start(env, envFingerprint, startGen, log).finally(
      () => {
        this.starting = null;
        this.startingFingerprint = null;
      },
    );
    return this.starting;
  }

  /**
   * The server for a call that does not depend on the permission mode (model
   * list, health check, session delete). A managed server that is running or
   * starting is reused whatever mode it was started for, so such a call never
   * restarts it under another session's prompt. A server is started (through
   * `ensure`) only when none is running (BOFF-35901).
   */
  async ensureAnyMode(
    resolveEnv: () => Promise<Record<string, string>>,
    log: (level: "info" | "error" | "debug", msg: string) => void,
  ): Promise<string> {
    const external = process.env["OPENCODE_URL"]?.trim();
    if (external) return external;
    const reused = await this.reuseRunningOrStarting();
    if (reused) return reused;
    const env = await resolveEnv();
    // A prompt may have started a server while the env was resolved: reuse it
    // rather than restarting it with this call's mode.
    const reusedAfterEnv = await this.reuseRunningOrStarting();
    if (reusedAfterEnv) return reusedAfterEnv;
    return this.ensure(async () => env, log);
  }

  /**
   * The managed server that is running, or the one being started (awaited),
   * whatever its mode; null when there is none or its start failed.
   */
  private async reuseRunningOrStarting(): Promise<string | null> {
    if (this.baseUrl && this.proc && this.proc.exitCode === null) {
      return this.baseUrl;
    }
    if (!this.starting) return null;
    const generation = this.shutdownGeneration;
    try {
      return await this.starting;
    } catch (err) {
      if (this.shutdownGeneration !== generation) throw err;
      return null;
    }
  }

  private async defaultHealthy(baseUrl: string): Promise<boolean> {
    try {
      const res = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(2000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async start(
    env: Record<string, string>,
    envFingerprint: string,
    generation: number,
    log: (level: "info" | "error" | "debug", msg: string) => void,
  ): Promise<string> {
    const explicitPortRaw = process.env["OPENCODE_PORT"]?.trim();
    const allowShared = isTruthyEnv(
      process.env["OPENCODE_ALLOW_SHARED_SERVER"],
    );
    let port: number;

    if (explicitPortRaw) {
      const parsedPort = Number(explicitPortRaw);
      if (
        !Number.isInteger(parsedPort) ||
        parsedPort < 1 ||
        parsedPort > 65535
      ) {
        throw new Error(`Invalid OPENCODE_PORT value: ${explicitPortRaw}`);
      }
      port = parsedPort;
      const candidateUrl = `http://localhost:${port}`;
      if (await this.healthCheckFn(candidateUrl)) {
        if (this.shutdownGeneration !== generation) {
          throw new Error("OpenCode server manager was shut down");
        }
        if (allowShared) {
          log(
            "info",
            `Reusing shared OpenCode server at ${candidateUrl} (OPENCODE_ALLOW_SHARED_SERVER=true)`,
          );
          this.baseUrl = candidateUrl;
          this.runningEnvFingerprint = envFingerprint;
          return candidateUrl;
        }
        throw new Error(
          `Port ${port} already has an OpenCode server running. Refusing to reuse an unverified server for this agent instance; set OPENCODE_URL or OPENCODE_ALLOW_SHARED_SERVER=true to share explicitly, or unset OPENCODE_PORT for isolated port allocation.`,
        );
      }
    } else {
      // Allocate an isolated free port (trying DEFAULT_PORT only when unused,
      // otherwise picking a free ephemeral localhost port) so concurrent agent
      // instances never collide or silently reuse another instance's server.
      port = await this.allocatePortFn(DEFAULT_PORT);
    }

    if (this.shutdownGeneration !== generation) {
      throw new Error("OpenCode server manager was shut down");
    }

    const baseUrl = `http://localhost:${port}`;
    log("info", `Starting managed opencode server on ${baseUrl}`);
    const proc = this.spawnFn([cliBin(), "serve", "--port", String(port)], {
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      // Its own process group, so stopping it also stops what it started
      // (BOFF-36977). On Windows a detached process would get no console.
      ...(process.platform === "win32" ? {} : { detached: true }),
    });
    this.proc = proc;
    liveServers.add(proc);
    installExitHook();
    for (let i = 0; i < this.maxHealthAttempts; i += 1) {
      if (this.shutdownGeneration !== generation) {
        stopServerProcess(proc);
        throw new Error("OpenCode server manager was shut down");
      }
      if (await this.healthCheckFn(baseUrl)) {
        if (this.shutdownGeneration !== generation) {
          stopServerProcess(proc);
          throw new Error("OpenCode server manager was shut down");
        }
        this.baseUrl = baseUrl;
        this.runningEnvFingerprint = envFingerprint;
        return baseUrl;
      }
      await this.sleepFn(500);
    }
    this.shutdown();
    throw new Error(
      `OpenCode server did not become healthy at ${baseUrl} within 30s`,
    );
  }

  /**
   * Stop the managed server for good: the plugin is shutting down, and a
   * later ensure() throws instead of starting a new server (BOFF-36977).
   */
  close(): void {
    this.closed = true;
    this.shutdown();
  }

  shutdown(): void {
    this.shutdownGeneration += 1;
    if (this.proc) stopServerProcess(this.proc);
    this.proc = null;
    this.baseUrl = null;
    this.runningEnvFingerprint = null;
  }
}

// ── Provider Implementation ─────────────────────────────────────────────

class OpenCodeProvider implements AIAgentProvider {
  readonly name = PROVIDER_NAME;
  private readonly instanceId: string;
  private readonly scopedDataHomeDir: string;
  private createdScopedDataHome = false;
  private sessions = new Map<string, ManagedSession>();
  private hostServices: HostServices | null = null;
  private logger: BoundLogger | null = null;
  private adapter: ProviderAdapter | null = null;
  /** The person's command approvals for OpenCode's requests (BOFF-36881). */
  private readonly approvals = new WorkspaceApprovals(() => this.hostServices, {
    log: (message) => this.log("warn", message),
  });
  private readonly server: OpenCodeServerManager;

  constructor(
    profileCtx?: ProfileContext,
    serverManager?: OpenCodeServerManager,
  ) {
    this.instanceId = crypto.randomUUID();
    const profileSegment = sanitizePathSegment(profileCtx?.name ?? "default");
    const baseDir = profileCtx?.dataDir?.trim()
      ? join(profileCtx.dataDir.trim(), "opencode-data")
      : tmpdir();
    this.scopedDataHomeDir = join(
      baseDir,
      `vibe-opencode-data-${profileSegment}-${process.pid}-${this.instanceId}`,
    );
    this.server = serverManager ?? new OpenCodeServerManager();
  }

  /**
   * Before a managed server is started: the installed OpenCode copies hold
   * one the provider supports. An OpenCode 2 alone (or a dead link) would
   * start a server that never answers this provider, so the reason and the
   * next step are reported instead (BOFF-36871). A server named by
   * OPENCODE_URL is not checked here; it answers for itself.
   */
  private async ensureUsableOpenCode(): Promise<void> {
    if (process.env["OPENCODE_URL"]?.trim()) return;
    const lookup = await findOpenCode();
    if (lookup.selected) return;
    if (!newerOpenCode(lookup) && !lookup.dangling.length) return;
    const state = readinessFromLookup(lookup);
    throw new Error(
      state.nextStep ? `${state.message} ${state.nextStep}` : state.message,
    );
  }

  /** Resolve the OpenCode server base URL, starting a managed server if needed. */
  private async resolveServerBaseUrl(
    permissionMode?: PermissionMode,
  ): Promise<string> {
    await this.ensureUsableOpenCode();
    return this.server.ensure(
      () => this.resolveCliEnv(permissionMode),
      (level, msg) => this.log(level, msg),
    );
  }

  /**
   * Server for calls that do not depend on the permission mode: reuses the
   * running managed server whatever its mode (BOFF-35901).
   */
  private async resolveReadServerBaseUrl(): Promise<string> {
    await this.ensureUsableOpenCode();
    return this.server.ensureAnyMode(
      () => this.resolveCliEnv(),
      (level, msg) => this.log(level, msg),
    );
  }

  /** Stop the managed OpenCode server and clean up scoped data home (called on plugin shutdown). */
  shutdownServer(): void {
    this.server.close();
    if (this.createdScopedDataHome) {
      this.createdScopedDataHome = false;
      try {
        rmSync(this.scopedDataHomeDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }

  /**
   * Lazily create (and cache) the server-side session for a local session. Done
   * at first prompt rather than at createSession() so the one-time server start
   * + DB migration is paid under the prompt's (long) timeout, not the create's.
   */
  private async ensureRemoteSession(
    session: ManagedSession,
    adapter: ProviderAdapter,
  ): Promise<string | undefined> {
    if (session.remoteSessionId) return session.remoteSessionId;
    if (!adapter.createRemoteSession) return undefined;
    const remoteId = await adapter.createRemoteSession(session.config);
    session.remoteSessionId = remoteId;
    this.log("debug", `Remote OpenCode session created: ${remoteId}`);
    return remoteId;
  }
  private currentMode: ProviderMode | null = null;

  setHostServices(hs: HostServices) {
    this.hostServices = hs;
    this.logger = new BoundLogger(hs.logger, `${PROVIDER_NAME}-provider`);
  }

  /**
   * OpenCode resolves provider credentials from its own auth store first and
   * env vars second. We point it at an instance-scoped data dir with 0700
   * permissions (off the operator's `~/.local/share/opencode` and never shared
   * across concurrent agent profiles) so a stale/personal login or another
   * profile never shadows a key the user saved in this agent's config bag.
   */
  private opencodeDataHome(): string {
    const explicit = process.env["OPENCODE_XDG_DATA_HOME"]?.trim();
    const home = explicit || this.scopedDataHomeDir;
    try {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      if (!explicit) {
        this.createdScopedDataHome = true;
        try {
          chmodSync(home, 0o700);
        } catch {
          /* best effort on platforms without POSIX chmod */
        }
      }
    } catch {
      /* best effort */
    }
    return home;
  }

  /**
   * Build the env for an `opencode run` spawn: the agent env, a scoped
   * XDG_DATA_HOME, plus every upstream provider key resolved from env → the
   * agent config bag. OpenCode is a multi-provider harness, so we surface all
   * keys we can and let the chosen `provider/model` pick the right one.
   */
  private async resolveCliEnv(
    permissionMode?: PermissionMode,
  ): Promise<Record<string, string>> {
    // Curate the env rather than spreading the whole agent process env: the
    // long-running daemon carries vars that make `opencode run` route its
    // answer through a TUI buffer (empty piped stdout). A minimal env — the
    // shell essentials + a scoped data dir + provider keys — matches a clean
    // shell invocation and makes the captured output deterministic.
    const env: Record<string, string> = {
      XDG_DATA_HOME: this.opencodeDataHome(),
      CI: "true",
      ...buildPermissionEnv(permissionMode, await opencodeCliMajor()),
    };
    for (const passthrough of [
      "HOME",
      "PATH",
      "USER",
      "LANG",
      "LC_ALL",
      "TMPDIR",
      "SHELL",
      "TERM",
    ]) {
      const v = process.env[passthrough];
      if (v) env[passthrough] = v;
    }
    return { ...env, ...(await this.resolveProviderKeys()) };
  }

  /**
   * The provider keys passed to the managed OpenCode server: each name in
   * FORWARDED_KEY_NAMES, from the agent env first, then the agent config bag
   * (env var name and config-bag key are the same).
   */
  private async resolveProviderKeys(): Promise<Record<string, string>> {
    const keys: Record<string, string> = {};
    for (const name of FORWARDED_KEY_NAMES) {
      const fromEnv = process.env[name]?.trim();
      if (fromEnv) {
        keys[name] = fromEnv;
        continue;
      }
      if (this.hostServices?.getConfig) {
        try {
          const v = (await this.hostServices.getConfig(name))?.trim();
          if (v) keys[name] = v;
        } catch {
          /* ignore a single key lookup failure */
        }
      }
    }
    return keys;
  }

  /**
   * Which forwarded keys are set, for error messages (BOFF-35901). Null when
   * OPENCODE_URL points at a server the agent does not start: its keys are
   * set on that server, not passed by the agent.
   */
  private async forwardedKeysSet(): Promise<ReadonlySet<string> | null> {
    if (process.env["OPENCODE_URL"]?.trim()) return null;
    return new Set(Object.keys(await this.resolveProviderKeys()));
  }

  getSupportedModes(): ProviderMode[] {
    return [...SUPPORTED_MODES];
  }

  getSupportedPermissionModes(_mode?: ProviderMode): PermissionMode[] {
    return [...SUPPORTED_PERMISSION_MODES];
  }

  getDisplayName(): string {
    return DISPLAY_NAME;
  }

  getPrereqApiPrefix(): string {
    return API_PREFIX;
  }

  getMode(): ProviderMode {
    if (!this.currentMode) {
      this.autoDetectMode();
    }
    return this.currentMode!;
  }

  setMode(mode: ProviderMode): void {
    if (!SUPPORTED_MODES.includes(mode)) {
      throw new Error(`${DISPLAY_NAME} does not support ${mode} mode`);
    }
    this.currentMode = mode;
    this.adapter = null;
    this.log("info", `Mode set to: ${mode}`);
  }

  getCapabilities(): AIProviderCapabilities {
    return {
      streaming: true,
      vision: false,
      fileAttachments: true,
      toolUse: true,
      mcpSupport: false,
      voiceMode: false,
      cancelSupport: true,
      modelListing: true,
      supportedPermissionModes: this.getSupportedPermissionModes(),
    };
  }

  async listModels(): Promise<AIModelInfo[]> {
    const adapter = this.getAdapter();
    // From the OpenCode server, so the list holds only models it can use on
    // this agent; an error (OpenCode not installed or not starting) reaches
    // the model route, which then answers an empty list (BOFF-35901).
    if (adapter.listModels) return adapter.listModels();
    return [];
  }

  async cancelRequest(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (session.abortController) {
      session.abortController.abort();
      session.abortController = null;
      session.status = "active";
      session.updatedAt = new Date().toISOString();
      this.log("info", `Request cancelled for session ${sessionId}`);
    }
  }

  async attachFiles(
    sessionId: string,
    files: AIFileAttachment[],
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    session.files.push(...files);
    session.updatedAt = new Date().toISOString();
    this.log(
      "debug",
      `Attached ${files.length} file(s) to session ${sessionId}`,
    );
  }

  async createSession(config: AISessionConfig): Promise<AISession> {
    if (config.permissionMode !== undefined) {
      normalizePermissionMode(config.permissionMode);
    }
    const id =
      (config.providerConfig?.["sessionId"] as string) || crypto.randomUUID();
    const now = new Date().toISOString();

    // Return existing session if already in memory
    const existing = this.sessions.get(id);
    if (existing) {
      existing.status = "active";
      existing.updatedAt = now;
      return {
        id,
        name: existing.config.name,
        status: "active",
        agentType: existing.config.agentType,
        provider: PROVIDER_NAME,
        config: existing.config,
        stats: existing.stats,
        createdAt: existing.createdAt,
        updatedAt: now,
      };
    }

    // The server-side session is created lazily on the first prompt (see
    // ensureRemoteSession) so createSession never blocks on the one-time
    // `opencode serve` start + DB migration.
    const session: ManagedSession = {
      id,
      config,
      status: "active",
      stats: {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      },
      files: [],
      remoteSessionId: null,
      abortController: null,
      createdAt: now,
      updatedAt: now,
    };

    this.sessions.set(id, session);
    this.log(
      "info",
      `Session created: ${id} (${config.name}) [${this.getMode()}]`,
    );

    return {
      id,
      name: config.name,
      status: "active",
      agentType: config.agentType,
      provider: PROVIDER_NAME,
      config,
      stats: session.stats,
      createdAt: now,
      updatedAt: now,
    };
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (session.status === "terminated")
      throw new Error("Session is terminated");

    session.status = "processing";
    // Cancel and session end stop this request too (BOFF-36870).
    const controller = new AbortController();
    session.abortController = controller;
    session.updatedAt = new Date().toISOString();
    const startTime = Date.now();

    const fullPrompt = this.buildFullPrompt(prompt, context, session);
    const model = normalizeRequestedModel(session.config.model);
    const adapter = this.getAdapter();

    try {
      const remoteId = await this.ensureRemoteSession(session, adapter);
      const result = await adapter.sendPrompt(
        fullPrompt,
        model,
        session.config,
        remoteId,
        { signal: controller.signal, approvalSessionId: session.id },
      );
      const durationMs = Date.now() - startTime;

      if (result.remoteSessionId && !session.remoteSessionId) {
        session.remoteSessionId = result.remoteSessionId;
      }

      const usedModel = reportedModel(model, result.metadata);
      this.updateStats(
        session,
        result.inputTokens,
        result.outputTokens,
        usedModel,
      );
      session.status = "active";
      this.releaseAbortController(session, controller);
      session.updatedAt = new Date().toISOString();

      return {
        content: result.content,
        model: usedModel,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs,
        metadata: result.metadata,
      };
    } catch (err) {
      this.settleFailedRequest(session, controller);
      throw err;
    }
  }

  /** Forget the request's controller unless a newer request replaced it. */
  private releaseAbortController(
    session: ManagedSession,
    controller: AbortController,
  ): void {
    if (session.abortController === controller) session.abortController = null;
  }

  /**
   * A failed request leaves the session in error, a cancelled one leaves it
   * ready for the next prompt (cancelRequest already set it active).
   */
  private settleFailedRequest(
    session: ManagedSession,
    controller: AbortController,
  ): void {
    // A cancelled request settles only after OpenCode confirmed the stop; a
    // prompt sent in the meantime owns the session's status by then.
    const superseded =
      session.abortController !== null &&
      session.abortController !== controller;
    this.releaseAbortController(session, controller);
    if (superseded) return;
    if (session.status !== "terminated") {
      session.status = controller.signal.aborted ? "active" : "error";
    }
    session.updatedAt = new Date().toISOString();
  }

  async streamPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
    onChunk?: (chunk: AIStreamChunk) => void,
  ): Promise<AIResponse> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (session.status === "terminated")
      throw new Error("Session is terminated");

    session.status = "processing";
    const controller = new AbortController();
    session.abortController = controller;
    session.updatedAt = new Date().toISOString();
    const startTime = Date.now();

    const fullPrompt = this.buildFullPrompt(prompt, context, session);
    const model = normalizeRequestedModel(session.config.model);
    const adapter = this.getAdapter();

    try {
      const remoteId = await this.ensureRemoteSession(session, adapter);
      const result = await adapter.streamPrompt(
        fullPrompt,
        model,
        session.config,
        onChunk ?? (() => {}),
        remoteId,
        { signal: controller.signal, approvalSessionId: session.id },
      );
      const durationMs = Date.now() - startTime;

      if (result.remoteSessionId && !session.remoteSessionId) {
        session.remoteSessionId = result.remoteSessionId;
      }

      const usedModel = reportedModel(model, result.metadata);
      this.updateStats(
        session,
        result.inputTokens,
        result.outputTokens,
        usedModel,
      );
      session.status = "active";
      this.releaseAbortController(session, controller);
      session.updatedAt = new Date().toISOString();

      return {
        content: result.content,
        model: usedModel,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs,
        metadata: result.metadata,
      };
    } catch (err) {
      this.settleFailedRequest(session, controller);
      throw err;
    }
  }

  async getSessionLogs(
    _sessionId: string,
    _filter?: AILogFilter,
  ): Promise<AILog[]> {
    return [];
  }

  async getUsageStats(sessionId: string): Promise<AIUsageStats> {
    const session = this.sessions.get(sessionId);
    return (
      session?.stats ?? {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      }
    );
  }

  async configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (config.permissionMode !== undefined) {
      normalizePermissionMode(config.permissionMode);
    }
    const prevMode = session.config.permissionMode;
    Object.assign(session.config, config);
    if (
      config.permissionMode !== undefined &&
      config.permissionMode !== prevMode
    ) {
      // Force fresh remote session on the server configured with the new policy.
      session.remoteSessionId = null;
    }
    session.updatedAt = new Date().toISOString();
  }

  async destroySession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      if (session.abortController) session.abortController.abort();

      // Clean up the managed-server remote session.
      if (session.remoteSessionId) {
        const adapter = this.getAdapter();
        if (adapter.destroyRemoteSession) {
          adapter
            .destroyRemoteSession(session.remoteSessionId, session.config)
            .catch(() => {});
        }
      }

      // Commands allowed for the session end with it.
      this.approvals.forgetSession(session.id);
      session.status = "terminated";
      session.updatedAt = new Date().toISOString();
      this.log("info", `Session terminated: ${sessionId}`);
    }
  }

  async listSessions(): Promise<AISession[]> {
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      name: s.config.name,
      status: s.status,
      agentType: s.config.agentType,
      provider: PROVIDER_NAME,
      config: s.config,
      stats: s.stats,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));
  }

  async getSessionStatus(sessionId: string): Promise<AISessionStatus> {
    return this.sessions.get(sessionId)?.status ?? "terminated";
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    const adapter = this.getAdapter();
    return adapter.healthCheck();
  }

  async getReadiness() {
    return opencodeReadiness();
  }

  // ── `vibe ai run` / `vibe ai sdk` integration ────────────────────────

  getCliLaunchSpec(): {
    binary: string;
    baseArgs?: string[];
    env?: Record<string, string>;
  } | null {
    const env: Record<string, string> = {};
    const port = process.env["OPENCODE_PORT"]?.trim();
    const url = process.env["OPENCODE_URL"]?.trim();
    if (port) env["OPENCODE_PORT"] = port;
    if (url) env["OPENCODE_URL"] = url;
    return { binary: launchBinary(), env };
  }

  async sdkOneShot(opts: {
    prompt: string;
    model?: string;
    maxTokens?: number;
    extras?: Record<string, unknown>;
  }): Promise<{ text: string; usage?: unknown }> {
    const adapter = new OpenCodeSdkAdapter(
      () => this.resolveServerBaseUrl(),
      () => this.forwardedKeysSet(),
    );
    const model = normalizeRequestedModel(opts.model);
    const config: AISessionConfig = {
      name: "vibe-ai-sdk",
      agentType: PROVIDER_NAME,
      model,
      maxTokens: opts.maxTokens,
      providerConfig: opts.extras,
    };
    const remoteSessionId = await adapter.createRemoteSession(config);
    const result = await adapter.sendPrompt(
      opts.prompt,
      model,
      config,
      remoteSessionId,
    );
    return {
      text: result.content,
      usage: {
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        model,
      },
    };
  }

  // ── Private Helpers ─────────────────────────────────────────────────

  private getAdapter(): ProviderAdapter {
    if (this.adapter) return this.adapter;

    // OpenCode is server-first: both "sdk" and "cli" mode route through the
    // managed `opencode serve` HTTP API, which returns clean structured
    // responses. (A one-shot `opencode run` against a pipe intermittently drops
    // its answer, so we do not use it.) The provider's mode is retained for the
    // UI but does not change the transport here.
    // OpenCode asks before shell commands in Accept edits; the person answers
    // through the workspace's command approvals (BOFF-36881).
    const approvals = this.approvals;
    this.adapter = new OpenCodeSdkAdapter(
      (permissionMode) => this.resolveServerBaseUrl(permissionMode),
      () => this.forwardedKeysSet(),
      () => this.resolveReadServerBaseUrl(),
      {
        decidePermission: (ask, context) => approvals.decide(ask, context),
        log: (level, message) => this.log(level, message),
      },
    );
    return this.adapter;
  }

  private autoDetectMode(): void {
    // SDK mode: check if OpenCode local server is configured (port or URL)
    const opencodeUrl = process.env["OPENCODE_URL"];
    const opencodePort = process.env["OPENCODE_PORT"];

    if (opencodeUrl || opencodePort) {
      this.currentMode = "sdk";
      this.log(
        "info",
        `Auto-detected SDK mode (${opencodeUrl ? "OPENCODE_URL" : "OPENCODE_PORT"} set)`,
      );
      return;
    }

    // CLI mode: check if the opencode binary exists
    try {
      // Cross-platform binary discovery via Bun.which (handles PATHEXT on Windows).
      if (Bun.which(CLI_COMMAND, { PATH: process.env.PATH })) {
        this.currentMode = "cli";
        this.log("info", "Auto-detected CLI mode (opencode binary found)");
        return;
      }
    } catch {
      // binary not found
    }

    this.currentMode = "cli";
    this.log(
      "info",
      "No OPENCODE_URL/OPENCODE_PORT or CLI binary found, defaulting to CLI mode (will error on use)",
    );
  }

  private buildFullPrompt(
    prompt: string,
    context: AIContext[] | undefined,
    session: ManagedSession,
  ): string {
    const parts: string[] = [];

    if (session.config.systemPrompt) {
      parts.push(`System: ${session.config.systemPrompt}\n`);
    }

    if (context && context.length > 0) {
      const contextStr = context
        .map((c) => `--- Context (${c.type}): ---\n${c.content}`)
        .join("\n\n");
      parts.push(contextStr);
    }

    if (session.files.length > 0) {
      const fileContext = session.files
        .map((f) => {
          const text =
            typeof f.content === "string"
              ? f.content
              : f.content.toString("utf-8");
          return `--- File: ${f.filename} (${f.mimeType}) ---\n${text}`;
        })
        .join("\n\n");
      parts.push(fileContext);
    }

    parts.push(prompt);
    return parts.join("\n\n");
  }

  private updateStats(
    session: ManagedSession,
    inputTokens: number,
    outputTokens: number,
    model: string,
  ): void {
    session.stats.inputTokens += inputTokens;
    session.stats.outputTokens += outputTokens;
    session.stats.requestCount += 1;
    // OpenCode costs depend on its configured backend -- no cost estimation

    if (!session.stats.modelBreakdown) session.stats.modelBreakdown = {};
    const breakdown = session.stats.modelBreakdown[model] ?? {
      inputTokens: 0,
      outputTokens: 0,
      requestCount: 0,
    };
    breakdown.inputTokens += inputTokens;
    breakdown.outputTokens += outputTokens;
    breakdown.requestCount += 1;
    session.stats.modelBreakdown[model] = breakdown;
  }

  private log(level: "info" | "warn" | "error" | "debug", msg: string) {
    this.logger?.[level](msg);
  }
}

// ── Plugin Export ────────────────────────────────────────────────────────

/** Version of the OpenCode the provider can run, or null when none. */
async function getSupportedCliVersion(): Promise<string | null> {
  return (await findOpenCode()).selected?.version ?? null;
}

const INSTALL_HINT = `bun add -g --trust ${CLI_NPM_SPEC}   (or: npm install -g ${CLI_NPM_SPEC})`;
const INSTALL_STEP =
  "Run `vibe ai install opencode` (or Plugins > OpenCode > Prerequisites > Install)";

export interface OpenCodeReadiness {
  installed: boolean;
  ready: boolean;
  version?: string;
  message: string;
  nextStep?: string;
}

/** A version line without the program name: "opencode v2.7.0" -> "2.7.0". */
function shortVersion(version: string): string {
  return version.replace(/^opencode\s+/i, "").replace(/^v(?=\d)/, "");
}

/** Readiness from a lookup of the installed OpenCode copies. */
export function readinessFromLookup(lookup: OpenCodeLookup): OpenCodeReadiness {
  const newer = newerOpenCode(lookup);
  const selected = lookup.selected;
  if (selected) {
    const version = selected.version ?? "installed";
    return {
      installed: true,
      ready: true,
      version,
      message: newer
        ? `${DISPLAY_NAME} ${shortVersion(version)} (used by VibeControls; your OpenCode ${newer.major}.x at ${newer.bin} is not changed)`
        : `${DISPLAY_NAME} ${shortVersion(version)}`,
    };
  }
  if (newer) {
    return {
      installed: true,
      ready: false,
      version: newer.version ?? undefined,
      message: `${DISPLAY_NAME} ${shortVersion(newer.version ?? `${newer.major}`)} is installed at ${newer.bin}, but this provider works with OpenCode ${SUPPORTED_OPENCODE_MAJOR}.x: OpenCode ${newer.major} has a new server interface that is still experimental.`,
      nextStep: `${INSTALL_STEP} to add OpenCode ${SUPPORTED_OPENCODE_MAJOR}.x for VibeControls only; your OpenCode ${newer.major} stays as it is. Then press Check again.`,
    };
  }
  const broken = lookup.unusable[0];
  if (broken) {
    return {
      installed: true,
      ready: false,
      message: `${DISPLAY_NAME} CLI is installed at ${broken.bin} but \`${CLI_COMMAND} --version\` failed.`,
      nextStep: `Reinstall it with \`vibe ai install opencode\` (by hand: ${INSTALL_HINT}), then press Check again.`,
    };
  }
  const dangling = lookup.dangling[0];
  if (dangling) {
    return {
      installed: false,
      ready: false,
      message: `The ${CLI_COMMAND} command at ${dangling} points to a file that no longer exists (left behind when another installer replaced OpenCode).`,
      nextStep: `Remove that link (\`rm ${dangling}\`), then ${INSTALL_STEP.charAt(0).toLowerCase()}${INSTALL_STEP.slice(1)}. Then press Check again.`,
    };
  }
  return {
    installed: false,
    ready: false,
    message: `${DISPLAY_NAME} CLI not found on PATH or in ~/.bun/bin.`,
    nextStep: `${INSTALL_STEP}. By hand: ${INSTALL_HINT}`,
  };
}

/**
 * Install/readiness state for the provider picker and `vibe ai list`.
 * OpenCode answers on its free default models without any account, so an
 * installed, supported CLI is ready. Does not start the managed server.
 * A replaced binary is noticed at the next check, also when it keeps the
 * path and the modification time (BOFF-36871).
 */
export async function opencodeReadiness(
  host: VendorCliEnv = hostEnv(),
): Promise<OpenCodeReadiness> {
  return readinessFromLookup(await findOpenCode(host));
}

export function createPrereqsRoutes(
  // Into the provider's own folder, next to any OpenCode the user installed
  // (BOFF-36871).
  install: () => InstallOutcome | Promise<InstallOutcome> = () =>
    installManagedOpenCode(),
  version: () =>
    string | null | Promise<string | null> = getSupportedCliVersion,
) {
  return new Elysia({ prefix: "/prereqs" })
    .get("/status", async () => {
      const found = await version();
      return {
        satisfied: Boolean(found),
        missing: found
          ? []
          : [
              {
                name: CLI_COMMAND,
                kind: "npm" as const,
                requiresSudo: false,
                description: `${DISPLAY_NAME} CLI (npm package ${CLI_NPM_SPEC})`,
              },
            ],
      };
    })
    .post("/install", async () => {
      if (await version())
        return prereqInstallResult(CLI_COMMAND, { ok: true, message: "" });
      const outcome = await install();
      if (outcome.ok && !(await version())) {
        return prereqInstallResult(CLI_COMMAND, {
          ok: false,
          message: `${outcome.message} finished, but OpenCode ${SUPPORTED_OPENCODE_MAJOR}.x still does not run.`,
          manual: INSTALL_HINT,
        });
      }
      return prereqInstallResult(CLI_COMMAND, {
        ...outcome,
        manual: INSTALL_HINT,
      });
    });
}

const PLUGIN_NAME = "opencode";
function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();

type OpenCodeVibePlugin = VibePlugin & {
  providers?: { ai?: AIAgentProvider };
};

export const createPlugin = (ctx: ProfileContext): OpenCodeVibePlugin => {
  // A loaded or reloaded plugin checks the installed OpenCode afresh.
  forgetOpenCodeLookup();
  const provider = new OpenCodeProvider(ctx);

  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: "ai.provider.ready",
    onInit: (hostServices: HostServices) => {
      provider.setHostServices(hostServices);
      new TelemetryEmitter(PLUGIN_NAME, PLUGIN_VERSION, hostServices).emit(
        "ai.provider.ready",
        { provider: PLUGIN_NAME },
      );
    },
    onShutdown: () => {
      for (const [id] of (provider as OpenCodeProvider)["sessions"]) {
        provider.destroySession(id).catch(() => {});
      }
      provider.shutdownServer();
    },
  });

  return {
    capabilities: {
      secrets: "read",
      subprocess: true,
      // Files command approvals for OpenCode's permission requests, so the
      // person can answer them in the session (BOFF-36881).
      gateway: true,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "OpenCode AI agent provider for VibeControls (SDK + CLI dual-mode)",
    tags: ["provider", "integration"],
    apiPrefix: API_PREFIX,
    prerequisites: [
      {
        name: CLI_COMMAND,
        kind: "npm",
        requiresSudo: false,
      },
    ],
    providers: { ai: provider },
    createRoutes: () => createPrereqsRoutes(),
    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,
  };
};
