/**
 * On a Mac, Docker is often OrbStack, and `docker` cannot answer until OrbStack is open: it does not open by
 * itself. So a test that uses Docker opens it when it is closed, and closes it again at the end, since left
 * open it holds memory for days. It is closed only when all of these hold:
 *   - this test opened it (something you had open stays open);
 *   - no container and no Linux machine is running in it, and no other test here is using it.
 * Anything it cannot find out counts as a reason to leave OrbStack open. Images and the build cache are kept.
 */

import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export interface Ran {
  code: number;
  out: string;
}
/** Runs a command to its end. A command that is missing or takes too long is a code other than 0, never an exception. */
export type Run = (cmd: string[], timeoutMs?: number) => Promise<Ran>;

const run: Run = async (cmd, timeoutMs = 20_000) => {
  try {
    const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    clearTimeout(timer);
    return { code, out: out.trim() };
  } catch {
    return { code: 127, out: "" };
  }
};

export interface OrbStackOptions {
  /** The container command the test uses. */
  docker?: string;
  platform?: string;
  run?: Run;
  /** Where each running test leaves a file named for its process. */
  claimsDir?: string;
  pid?: number;
  alive?: (pid: number) => boolean;
  log?: (line: string) => void;
  /** How long to wait for Docker to answer once it is opened. */
  startMs?: number;
  /** How long to wait for it to close, and between looks. */
  waitMs?: number;
  pollMs?: number;
}

export interface OrbStackWatch {
  /** Call once when the test is over, however it ended. Never throws. */
  release(): Promise<"closed" | "left open" | "nothing to do">;
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
};

/** Call before the test's first docker command. Opens OrbStack when Docker is OrbStack's and it is closed. */
export async function openOrbStack(o: OrbStackOptions = {}): Promise<OrbStackWatch> {
  const nothing: OrbStackWatch = { release: async () => "nothing to do" };
  const docker = o.docker ?? "docker";
  if ((o.platform ?? process.platform) !== "darwin" || basename(docker) !== "docker") return nothing;
  const go = o.run ?? run;
  const log = o.log ?? console.log;
  const pid = o.pid ?? process.pid;
  const alive = o.alive ?? isAlive;
  const claims = o.claimsDir ?? join(tmpdir(), "llm-super-bench-orbstack");
  const claim = join(claims, String(pid));

  // The app or its engine. pgrep only reads the process list, where `orb` could open it. 0: found, 1: none.
  const running = async (): Promise<boolean | null> => {
    const { code } = await go(["pgrep", "-f", "/OrbStack\\.app/Contents/(MacOS/OrbStack|Frameworks/OrbStack Helper)"]);
    return code === 0 ? true : code === 1 ? false : null;
  };

  try {
    await mkdir(claims, { recursive: true });
    await writeFile(claim, "");
  } catch {
    return nothing;
  }

  let opened = false;
  if ((await running()) === false) {
    // The address docker would use, which it can say with nothing running. Docker Desktop's or a remote one is not ours to open.
    const host = await go([docker, "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
    if (host.code === 0 && /[/.]orbstack\//i.test(host.out)) {
      log("Opening OrbStack, which this test needs for Docker. It is closed again at the end.");
      opened = (await go(["orb", "start"], 60_000)).code === 0;
      const until = Date.now() + (o.startMs ?? 60_000);
      while (opened && (await go([docker, "info"])).code !== 0 && Date.now() < until) await Bun.sleep(o.pollMs ?? 500);
      if (!opened) log("OrbStack could not be opened. Open it yourself, then run this again.");
    }
  }

  const othersUsingIt = async (): Promise<boolean> => {
    for (const name of await readdir(claims)) {
      const other = Number(name);
      if (!Number.isInteger(other) || other <= 0 || other === pid) continue;
      if (alive(other)) return true;
      await rm(join(claims, name), { force: true });
    }
    return false;
  };

  /** Why it should stay open, or null when closing it takes nothing from anybody. */
  const inUse = async (): Promise<string | null> => {
    if (await othersUsingIt()) return "another test is using it";
    const containers = await go([docker, "ps", "-q"]);
    if (containers.code !== 0) return "its containers could not be listed";
    if (containers.out !== "") return "a container is running in it";
    const machines = await go(["orb", "list"]);
    if (machines.code !== 0) return "its Linux machines could not be listed";
    if (/\brunning\b/i.test(machines.out)) return "a Linux machine is running in it";
    return null;
  };

  const closed = async (): Promise<boolean> => {
    const until = Date.now() + (o.waitMs ?? 15_000);
    for (;;) {
      if ((await running()) === false) return true;
      if (Date.now() >= until) return false;
      await Bun.sleep(o.pollMs ?? 500);
    }
  };

  let released = false;
  return {
    async release() {
      if (released) return "nothing to do";
      released = true;
      try {
        await rm(claim, { force: true });
        if (!opened || (await running()) === false) return "nothing to do";
        const why = await inUse();
        if (why !== null) {
          log(`This test opened OrbStack, but left it open: ${why}.`);
          return "left open";
        }
        await go(["orb", "stop"], 60_000);
        // That ends the engine. The app, with its menu, can stay open without it.
        if ((await running()) !== false) await go(["osascript", "-e", 'quit app "OrbStack"']);
        if (!(await closed())) {
          log("This test opened OrbStack and could not close it. Quit it from its menu when you are done.");
          return "left open";
        }
        log("Closed OrbStack, which this test had opened.");
        return "closed";
      } catch {
        return "left open";
      }
    },
  };
}
