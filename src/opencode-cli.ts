/**
 * Which OpenCode binary the provider runs, and its own install of a
 * supported OpenCode (BOFF-36871).
 *
 * The provider drives `opencode serve` through the OpenCode 1.x server API.
 * OpenCode 2 (from its official installer since late 2026) has a new server
 * API that its own description still calls experimental, with other routes,
 * a password on every request and other events, so the provider keeps to
 * 1.x. A machine can have both: the user's OpenCode 2 on PATH, and an
 * OpenCode 1 that the provider installs for itself into
 * `~/.boff/vibecontrols/tools/opencode-1`, where it does not replace or
 * shadow the user's own `opencode`. The provider uses the first supported
 * copy it finds.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  binaryVersion,
  clearVersionCache,
  danglingCliLinks,
  hostEnv,
  parseVersion,
  resolveCli,
  resolveCliAll,
  type InstallOutcome,
  type VendorCliEnv,
} from "./vendor-cli.js";

export const OPENCODE_COMMAND = "opencode";
/** The OpenCode major this provider supports. */
export const SUPPORTED_OPENCODE_MAJOR = 1;
/** The npm package of the OpenCode CLI (`opencode` on npm is another package). */
export const OPENCODE_NPM_PACKAGE = "opencode-ai";
export const OPENCODE_NPM_SPEC = `${OPENCODE_NPM_PACKAGE}@${SUPPORTED_OPENCODE_MAJOR}`;
/** The first start on a new machine can be slow (OpenCode migrates its data). */
const VERSION_TIMEOUT_MS = 30_000;

/** Folder of the provider's own OpenCode install. */
export function managedOpenCodeDir(host: VendorCliEnv = hostEnv()): string {
  return join(
    host.home,
    ".boff",
    "vibecontrols",
    "tools",
    `${OPENCODE_COMMAND}-${SUPPORTED_OPENCODE_MAJOR}`,
  );
}

/** The binary of the provider's own install, or null when there is none. */
export function managedOpenCodeBinary(
  host: VendorCliEnv = hostEnv(),
): string | null {
  const pkgDir = join(
    managedOpenCodeDir(host),
    "node_modules",
    OPENCODE_NPM_PACKAGE,
  );
  const manifest = host.readText?.(join(pkgDir, "package.json"));
  if (!manifest) return null;
  let bin: unknown;
  try {
    bin = (JSON.parse(manifest) as { bin?: unknown }).bin;
  } catch {
    return null;
  }
  const rel =
    typeof bin === "string"
      ? bin
      : bin !== null && typeof bin === "object"
        ? (bin as Record<string, unknown>)[OPENCODE_COMMAND]
        : undefined;
  if (typeof rel !== "string" || !rel) return null;
  const full = join(pkgDir, rel);
  return host.exists(full) ? full : null;
}

export interface OpenCodeInstall {
  bin: string;
  /** First line of `--version`, or null when it did not run. */
  version: string | null;
  major: number | null;
  supported: boolean;
}

export interface OpenCodeLookup {
  /** The copy the provider runs, or null when none is usable. */
  selected: OpenCodeInstall | null;
  /** Copies found before it that cannot be used (other major, broken). */
  unusable: OpenCodeInstall[];
  /** `opencode` links whose target is gone. */
  dangling: string[];
}

let selectedBinary: string | null = null;

/** The binary the last lookup chose (null before one, or when none). */
export function selectedOpenCodeBinary(): string | null {
  return selectedBinary;
}

/** Forget the chosen binary and every cached version (plugin reload). */
export function forgetOpenCodeLookup(): void {
  selectedBinary = null;
  clearVersionCache();
}

/**
 * Look at every installed OpenCode, in PATH order and then the provider's
 * own install, and choose the first supported one. Version checks are cached
 * per binary until the file changes, so this is cheap on every check.
 */
export async function findOpenCode(
  host: VendorCliEnv = hostEnv(),
): Promise<OpenCodeLookup> {
  const paths = resolveCliAll(OPENCODE_COMMAND, host);
  const managed = managedOpenCodeBinary(host);
  if (managed && !paths.includes(managed)) paths.push(managed);
  const dangling = danglingCliLinks(OPENCODE_COMMAND, host);
  const unusable: OpenCodeInstall[] = [];
  for (const bin of paths) {
    const version = await binaryVersion(
      bin,
      host,
      ["--version"],
      VERSION_TIMEOUT_MS,
    );
    const parsed = parseVersion(version);
    const major = parsed ? parsed[0] : null;
    // A version line without a number is taken as usable, as before.
    const supported =
      version !== null && (major === null || major <= SUPPORTED_OPENCODE_MAJOR);
    const install: OpenCodeInstall = { bin, version, major, supported };
    if (supported) {
      selectedBinary = bin;
      return { selected: install, unusable, dangling };
    }
    unusable.push(install);
  }
  selectedBinary = null;
  return { selected: null, unusable, dangling };
}

/** A copy of another OpenCode major that is installed, if any. */
export function newerOpenCode(lookup: OpenCodeLookup): OpenCodeInstall | null {
  return (
    lookup.unusable.find(
      (i) => i.major !== null && i.major > SUPPORTED_OPENCODE_MAJOR,
    ) ?? null
  );
}

const MANAGED_PACKAGE_JSON = `${JSON.stringify(
  {
    name: "vibecontrols-opencode",
    private: true,
    description:
      "OpenCode for the VibeControls OpenCode provider. Managed by the provider; safe to delete.",
  },
  null,
  2,
)}\n`;

function lastLines(text: string, count = 4): string {
  return text.trim().split("\n").slice(-count).join("\n").trim();
}

/**
 * Install the supported OpenCode into the provider's own folder. Bun first
 * (the agent runs on it), npm second. OpenCode's package links its native
 * binary in an install script, so the package is trusted explicitly.
 */
export async function installManagedOpenCode(
  host: VendorCliEnv = hostEnv(),
  timeoutMs = 240_000,
): Promise<InstallOutcome> {
  const dir = managedOpenCodeDir(host);
  const manual = `bun add --cwd ${dir} --trust ${OPENCODE_NPM_SPEC}   (or: npm install -g ${OPENCODE_NPM_SPEC})`;
  try {
    mkdirSync(dir, { recursive: true });
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) writeFileSync(manifest, MANAGED_PACKAGE_JSON);
  } catch (err) {
    return {
      ok: false,
      message: `The folder ${dir} could not be prepared (${err instanceof Error ? err.message : String(err)}).`,
      manual,
    };
  }
  const failures: string[] = [];
  const bun =
    resolveCli("bun", host) ??
    (/^bun(\.exe)?$/i.test(basename(host.execPath)) ? host.execPath : null);
  if (bun) {
    const cmd = [bun, "add", "--cwd", dir, "--trust", OPENCODE_NPM_SPEC];
    const res = await host.run(cmd, { timeoutMs });
    if (res.exitCode === 0) {
      forgetOpenCodeLookup();
      return { ok: true, message: cmd.join(" "), manual };
    }
    failures.push(
      `bun: ${lastLines(res.stderr || res.stdout) || `exit ${res.exitCode}`}`,
    );
  }
  const npm = resolveCli("npm", host);
  if (npm) {
    const cmd = [
      npm,
      "install",
      "--prefix",
      dir,
      `--allow-scripts=${OPENCODE_NPM_PACKAGE}`,
      OPENCODE_NPM_SPEC,
    ];
    const res = await host.run(cmd, { timeoutMs });
    if (res.exitCode === 0) {
      forgetOpenCodeLookup();
      return { ok: true, message: cmd.join(" "), manual };
    }
    failures.push(
      `npm: ${lastLines(res.stderr || res.stdout) || `exit ${res.exitCode}`}`,
    );
  }
  if (!bun && !npm) {
    return {
      ok: false,
      message: `Neither bun nor npm was found on this machine, so ${OPENCODE_NPM_SPEC} cannot be installed automatically. Install Bun (https://bun.sh) or Node.js, then try again.`,
      manual,
    };
  }
  return {
    ok: false,
    message: `Installing ${OPENCODE_NPM_SPEC} into ${dir} failed. ${failures.join(" | ")}`,
    manual,
  };
}
