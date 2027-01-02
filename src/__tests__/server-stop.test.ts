/**
 * Stopping the managed `opencode serve` (BOFF-36977).
 *
 * `vibe stop` left `opencode serve --port 3100` running with parent pid 1: the
 * server ignored SIGTERM, and the provider only ever sent SIGTERM. The server
 * is now stopped with SIGTERM, then SIGKILL after a grace period, and on POSIX
 * its whole process group is signalled, so what it started stops as well.
 */
import { describe, expect, it } from "bun:test";

import { OpenCodeServerManager, stopServerProcess } from "../index.js";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(25);
  }
  return check();
}

const posix = process.platform !== "win32";

describe("stopServerProcess (BOFF-36977)", () => {
  it.if(posix)(
    "kills a server that ignores SIGTERM, and the child it started",
    async () => {
      // A stand-in for the server: ignores SIGTERM and starts a child that
      // prints its pid, the way `opencode serve` runs helper processes.
      const proc = Bun.spawn(
        ["sh", "-c", "trap '' TERM; sleep 30 & echo $!; wait"],
        { stdin: "ignore", stdout: "pipe", stderr: "ignore", detached: true },
      );
      const reader = proc.stdout.getReader();
      const first = await reader.read();
      reader.releaseLock();
      const childPid = Number(new TextDecoder().decode(first.value).trim());
      expect(Number.isInteger(childPid)).toBe(true);
      expect(alive(childPid)).toBe(true);

      stopServerProcess(proc, 100);
      // SIGTERM alone is ignored: still running right after it.
      await Bun.sleep(30);
      expect(proc.exitCode === null && proc.signalCode === null).toBe(true);

      expect(await waitUntil(() => !alive(proc.pid), 5_000)).toBe(true);
      expect(await waitUntil(() => !alive(childPid), 5_000)).toBe(true);
      expect(proc.signalCode).toBe("SIGKILL");
    },
    15_000,
  );

  it.if(posix)(
    "lets a server that honours SIGTERM exit without SIGKILL",
    async () => {
      const proc = Bun.spawn(["sleep", "30"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        detached: true,
      });
      stopServerProcess(proc, 2_000);
      await proc.exited;
      expect(proc.signalCode).toBe("SIGTERM");
    },
    15_000,
  );

  it("falls back to the process itself when it has no pid, and skips one that already exited", () => {
    const signals: Array<string | number | undefined> = [];
    const fake = {
      exitCode: null as number | null,
      kill(signal?: string | number) {
        signals.push(signal);
        this.exitCode = 0;
      },
    };
    stopServerProcess(fake, 10);
    expect(signals).toEqual(["SIGTERM"]);

    const exited = {
      exitCode: 0,
      kill() {
        signals.push("unexpected");
      },
    };
    stopServerProcess(exited, 10);
    expect(signals).toEqual(["SIGTERM"]);
  });
});

describe("OpenCodeServerManager.close (BOFF-36977)", () => {
  it("starts no server after the plugin shut down, so none is left behind", async () => {
    let spawned = 0;
    const mgr = new OpenCodeServerManager({
      spawnFn: (() => {
        spawned += 1;
        return { pid: undefined, exitCode: null, kill: () => {} };
      }) as unknown as typeof Bun.spawn,
      healthCheckFn: async () => true,
      allocatePortFn: async () => 45123,
      sleepFn: async () => {},
    });
    mgr.close();
    // Ending a session during shutdown asks for a server to delete its
    // remote session; that must fail instead of starting a new server.
    await expect(
      mgr.ensure(
        async () => ({}),
        () => {},
      ),
    ).rejects.toThrow(/closed/);
    await expect(
      mgr.ensureAnyMode(
        async () => ({}),
        () => {},
      ),
    ).rejects.toThrow(/closed/);
    expect(spawned).toBe(0);
  });

  it("still restarts after a plain shutdown (a mode or key change)", async () => {
    let spawned = 0;
    const mgr = new OpenCodeServerManager({
      spawnFn: (() => {
        spawned += 1;
        return { pid: undefined, exitCode: null, kill: () => {} };
      }) as unknown as typeof Bun.spawn,
      healthCheckFn: async () => true,
      allocatePortFn: async () => 45124,
      sleepFn: async () => {},
    });
    mgr.shutdown();
    await expect(
      mgr.ensure(
        async () => ({}),
        () => {},
      ),
    ).resolves.toBe("http://localhost:45124");
    expect(spawned).toBe(1);
    mgr.close();
  });
});
