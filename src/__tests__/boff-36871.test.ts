/**
 * OpenCode 2 next to OpenCode 1, replaced binaries and dead links
 * (BOFF-36871).
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPlugin, launchBinary, opencodeReadiness } from "../index.js";
import {
  findOpenCode,
  forgetOpenCodeLookup,
  installManagedOpenCode,
  managedOpenCodeBinary,
  managedOpenCodeDir,
  selectedOpenCodeBinary,
} from "../opencode-cli.js";
import {
  cliVersion,
  clearVersionCache,
  danglingCliLinks,
  hostEnv,
  resolveCli,
  type RunResult,
  type VendorCliEnv,
} from "../vendor-cli.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  forgetOpenCodeLookup();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** The real host, with its own PATH and home. */
function realHost(binDir: string, home: string): VendorCliEnv {
  return { ...hostEnv(), env: { PATH: binDir }, home };
}

/** A host where each listed binary prints its version. */
function fakeHost(
  versions: Record<string, string | null>,
  options: {
    home?: string;
    managed?: { bin: string; version: string };
    run?: (cmd: string[]) => RunResult;
    dangling?: string[];
  } = {},
): VendorCliEnv & { calls: string[][] } {
  const calls: string[][] = [];
  const home = options.home ?? "/home/u";
  const files = new Set(Object.keys(versions));
  const managedPkg = join(
    managedOpenCodeDir({ ...hostEnv(), home }),
    "node_modules",
    "opencode-ai",
  );
  if (options.managed) files.add(options.managed.bin);
  return {
    platform: "linux",
    env: { PATH: "/usr/bin:/home/u/.opencode/bin" },
    home,
    execPath: "/usr/bin/bun",
    exists: (p) => files.has(p),
    isDanglingLink: (p) => (options.dangling ?? []).includes(p),
    fileStamp: () => "same",
    readText: (p) =>
      options.managed && p === join(managedPkg, "package.json")
        ? JSON.stringify({ bin: { opencode: "./bin/opencode.exe" } })
        : null,
    calls,
    run: (cmd) => {
      calls.push(cmd);
      if (options.run) return options.run(cmd);
      const bin = cmd[0] ?? "";
      const version =
        options.managed && bin === options.managed.bin
          ? options.managed.version
          : versions[bin];
      return version === null || version === undefined
        ? { exitCode: 1, stdout: "", stderr: "broken" }
        : { exitCode: 0, stdout: `${version}\n`, stderr: "" };
    },
  };
}

describe("version cache notices a replaced binary (BOFF-36871)", () => {
  it("sees a new version at the same path with the same modification time", async () => {
    const bin = tempDir("oc-bin-");
    const home = tempDir("oc-home-");
    const target = join(bin, "opencode");
    const write = (version: string): void => {
      // Like the npm packages: written elsewhere, moved into place, and the
      // same fixed timestamp (1985) on every version.
      const staged = join(bin, ".staged");
      writeFileSync(staged, `#!/bin/sh\necho "opencode v${version}"\n`);
      chmodSync(staged, 0o755);
      utimesSync(staged, 499_132_800, 499_132_800);
      renameSync(staged, target);
    };
    clearVersionCache();
    write("2.7.0");
    const host = realHost(bin, home);
    expect(await cliVersion("opencode", host)).toBe("opencode v2.7.0");
    write("1.19.6");
    expect(await cliVersion("opencode", host)).toBe("opencode v1.19.6");
    const ready = await opencodeReadiness(host);
    expect(ready).toMatchObject({ ready: true, version: "opencode v1.19.6" });
  });

  it("drops the chosen binary and cached versions when the plugin is loaded again", async () => {
    await findOpenCode(fakeHost({ "/usr/bin/opencode": "1.19.6" }));
    expect(selectedOpenCodeBinary()).toBe("/usr/bin/opencode");
    const dataDir = tempDir("oc-plugin-");
    createPlugin({ name: "reload", dataDir });
    expect(selectedOpenCodeBinary()).toBeNull();
  });
});

describe("dead opencode links (BOFF-36871)", () => {
  it("skips a dead link and says how to fix it", async () => {
    const bin = tempDir("oc-dead-");
    const home = tempDir("oc-home-");
    const link = join(bin, "opencode");
    symlinkSync(join(bin, "gone", "opencode.exe"), link);
    const host = realHost(bin, home);
    expect(resolveCli("opencode", host)).toBeNull();
    expect(danglingCliLinks("opencode", host)).toEqual([link]);
    const state = await opencodeReadiness(host);
    expect(state).toMatchObject({ installed: false, ready: false });
    expect(state.message).toContain(
      `${link} points to a file that no longer exists`,
    );
    expect(state.nextStep).toContain(`rm ${link}`);
    expect(state.nextStep).toContain("vibe ai install opencode");
  });
});

describe("OpenCode 2 next to the provider's OpenCode 1 (BOFF-36871)", () => {
  const v2 = "/home/u/.opencode/bin/opencode";

  it("uses the provider's own OpenCode 1 when OpenCode 2 comes first on PATH", async () => {
    const managedBin = join(
      managedOpenCodeDir({ ...hostEnv(), home: "/home/u" }),
      "node_modules",
      "opencode-ai",
      "bin",
      "opencode.exe",
    );
    const host = fakeHost(
      { [v2]: "opencode v2.7.0" },
      { managed: { bin: managedBin, version: "1.19.6" } },
    );
    expect(managedOpenCodeBinary(host)).toBe(managedBin);
    const lookup = await findOpenCode(host);
    expect(lookup.selected?.bin).toBe(managedBin);
    expect(lookup.unusable.map((i) => i.major)).toEqual([2]);
    expect(selectedOpenCodeBinary()).toBe(managedBin);
    const state = await opencodeReadiness(host);
    expect(state).toMatchObject({ ready: true, version: "1.19.6" });
    expect(state.message).toContain("your OpenCode 2.x");
  });

  it("launches the provider's own OpenCode 1 before any lookup after a reload", () => {
    const managedBin = join(
      managedOpenCodeDir({ ...hostEnv(), home: "/home/u" }),
      "node_modules",
      "opencode-ai",
      "bin",
      "opencode.exe",
    );
    const host = fakeHost(
      { [v2]: "opencode v2.7.0" },
      { managed: { bin: managedBin, version: "1.19.6" } },
    );
    forgetOpenCodeLookup();
    expect(launchBinary(host)).toBe(managedBin);
    expect(launchBinary(fakeHost({ [v2]: "opencode v2.7.0" }))).toBe(
      "opencode",
    );
  });

  it("prefers a supported OpenCode on PATH", async () => {
    const host = fakeHost({ "/usr/bin/opencode": "1.18.0", [v2]: "2.7.0" });
    expect((await findOpenCode(host)).selected?.bin).toBe("/usr/bin/opencode");
  });

  it("explains OpenCode 2 alone and offers the side-by-side install", async () => {
    const state = await opencodeReadiness(
      fakeHost({ [v2]: "opencode v2.7.0" }),
    );
    expect(state).toMatchObject({
      installed: true,
      ready: false,
      version: "opencode v2.7.0",
    });
    expect(state.message).toContain("still experimental");
    // The program name is not repeated in front of the version.
    expect(state.message).toStartWith("OpenCode 2.7.0 is installed at");
    expect(state.nextStep).toContain("for VibeControls only");
    expect(state.nextStep).toContain("stays as it is");
  });

  it("treats a package.json without a usable bin as no install", () => {
    const host: VendorCliEnv = {
      ...fakeHost({}),
      readText: () => JSON.stringify({ bin: 5 }),
    };
    expect(managedOpenCodeBinary(host)).toBeNull();
    expect(
      managedOpenCodeBinary({ ...fakeHost({}), readText: () => "{" }),
    ).toBeNull();
    expect(
      managedOpenCodeBinary({
        ...fakeHost({}),
        readText: () => JSON.stringify({ bin: "./bin/opencode.exe" }),
      }),
    ).toBeNull();
  });
});

describe("installManagedOpenCode (BOFF-36871)", () => {
  it("installs OpenCode 1.x with Bun into the provider's own folder", async () => {
    const home = tempDir("oc-install-");
    const host = fakeHost({ "/usr/bin/bun": "1.5.0" }, { home });
    const out = await installManagedOpenCode(host);
    const dir = managedOpenCodeDir(host);
    expect(out.ok).toBe(true);
    expect(host.calls.at(-1)).toEqual([
      "/usr/bin/bun",
      "add",
      "--cwd",
      dir,
      "--trust",
      "opencode-ai@1",
    ]);
    const manifest = JSON.parse(
      readFileSync(join(dir, "package.json"), "utf8"),
    ) as { private: boolean };
    expect(manifest.private).toBe(true);
  });

  it("falls back to npm and reports both failures", async () => {
    const home = tempDir("oc-install-");
    const host = fakeHost(
      { "/usr/bin/bun": "1.5.0", "/usr/bin/npm": "11.0.0" },
      {
        home,
        run: (cmd) =>
          cmd.includes("--prefix")
            ? { exitCode: 0, stdout: "", stderr: "" }
            : { exitCode: 1, stdout: "", stderr: "bun broke" },
      },
    );
    const ok = await installManagedOpenCode(host);
    expect(ok.ok).toBe(true);
    expect(host.calls.at(-1)).toContain("--prefix");

    const failing = fakeHost(
      { "/usr/bin/bun": "1.5.0", "/usr/bin/npm": "11.0.0" },
      { home, run: () => ({ exitCode: 1, stdout: "", stderr: "no network" }) },
    );
    const bad = await installManagedOpenCode(failing);
    expect(bad.ok).toBe(false);
    expect(bad.message).toContain("bun: no network");
    expect(bad.message).toContain("npm: no network");
    expect(bad.manual).toContain("opencode-ai@1");
  });

  it("says what to install when neither bun nor npm exists", async () => {
    const home = tempDir("oc-install-");
    const host = { ...fakeHost({}, { home }), execPath: "/opt/agent/vibe" };
    const out = await installManagedOpenCode(host);
    expect(out.ok).toBe(false);
    expect(out.message).toContain("Neither bun nor npm");
  });

  it("reports a folder it cannot create", async () => {
    const home = tempDir("oc-install-");
    // A file where the folder should go.
    mkdirSync(join(home, ".boff", "vibecontrols"), { recursive: true });
    writeFileSync(join(home, ".boff", "vibecontrols", "tools"), "x");
    const out = await installManagedOpenCode(fakeHost({}, { home }));
    expect(out.ok).toBe(false);
    expect(out.message).toContain("could not be prepared");
    expect(existsSync(managedOpenCodeDir({ ...hostEnv(), home }))).toBe(false);
  });
});
