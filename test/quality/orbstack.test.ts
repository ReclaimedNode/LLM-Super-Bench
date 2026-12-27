import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOrbStack } from "../../src/quality/orbstack.ts";
import type { OrbStackOptions } from "../../src/quality/orbstack.ts";

let dir = "";
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "slb-orb-test-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const ORB = "unix:///Users/me/.orbstack/run/docker.sock";

/** A Mac with OrbStack on it, as far as these commands can tell. As on a real one, docker does not open it. */
function mac(start: { engine?: boolean; app?: boolean; host?: string; containers?: string; machines?: string; startWorks?: boolean; startsApp?: boolean; stopWorks?: boolean; slow?: number; psFails?: boolean; pgrepFails?: boolean } = {}) {
  const s = { engine: false, app: false, host: ORB, containers: "", machines: "NAME  STATE  DISTRO", startWorks: true, startsApp: false, stopWorks: true, slow: 0, psFails: false, pgrepFails: false, ...start };
  const calls: string[] = [];
  const lines: string[] = [];
  const options: OrbStackOptions = {
    platform: "darwin", claimsDir: dir, pid: 100, alive: () => false, startMs: 1000, waitMs: 5, pollMs: 1, log: (l) => lines.push(l),
    run: async (cmd) => {
      const c = cmd.join(" ");
      calls.push(c);
      if (c.startsWith("pgrep")) return { code: s.pgrepFails ? 127 : s.engine || s.app ? 0 : 1, out: "" };
      if (c.startsWith("docker context inspect")) return { code: 0, out: s.host };
      if (c === "docker info") return { code: s.engine && s.slow-- <= 0 ? 0 : 1, out: "" };
      if (c === "docker ps -q") return { code: s.psFails ? 1 : 0, out: s.containers };
      if (c === "orb list") return { code: 0, out: s.machines };
      if (c === "orb start") { if (s.startWorks) { s.engine = true; s.app = s.startsApp; } return { code: s.startWorks ? 0 : 1, out: "" }; }
      if (c === "orb stop") { if (s.stopWorks) s.engine = false; return { code: 0, out: "" }; }
      if (c.startsWith("osascript")) { if (s.stopWorks) s.app = false; return { code: 0, out: "" }; }
      throw new Error(`unexpected command: ${c}`);
    },
  };
  const closing = () => calls.some((c) => c.startsWith("osascript") || c === "orb stop");
  return { s, calls, lines, options, closing };
}

describe("OrbStack for a test that uses Docker", () => {
  test("opened when closed, waited for, and closed at the end", async () => {
    const m = mac({ slow: 3 });
    const w = await openOrbStack(m.options);
    expect(m.s.engine).toBe(true);
    expect(m.calls.filter((c) => c === "docker info").length).toBe(4);
    expect(await w.release()).toBe("closed");
    expect(m.s.engine).toBe(false);
    expect(m.calls.some((c) => c.startsWith("osascript"))).toBe(false);
    expect(await readdir(dir)).toEqual([]);
  });

  test("the app is quit too when it is still open after the engine stops", async () => {
    const m = mac({ startsApp: true });
    expect(await (await openOrbStack(m.options)).release()).toBe("closed");
    expect(m.s.app).toBe(false);
  });

  test("left alone when it was open before", async () => {
    for (const open of [{ engine: true }, { app: true, engine: true }]) {
      const m = mac(open);
      expect(await (await openOrbStack(m.options)).release()).toBe("nothing to do");
      expect(m.calls).not.toContain("orb start");
      expect(m.closing()).toBe(false);
    }
  });

  test("not opened when docker is another program's or another computer's, or pgrep cannot say", async () => {
    for (const o of [{ host: "unix:///Users/me/.docker/run/docker.sock" }, { host: "ssh://me@orbstack-box" }, { pgrepFails: true }]) {
      const m = mac(o);
      expect(await (await openOrbStack(m.options)).release()).toBe("nothing to do");
      expect(m.calls).not.toContain("orb start");
      expect(m.closing()).toBe(false);
    }
  });

  test("says so when it cannot be opened, and closes nothing", async () => {
    const m = mac({ startWorks: false });
    expect(await (await openOrbStack(m.options)).release()).toBe("nothing to do");
    expect(m.lines.join()).toContain("could not be opened");
    expect(m.closing()).toBe(false);
  });

  for (const [why, state] of [
    ["a container is running", { containers: "abc123" }],
    ["a Linux machine is running", { machines: "NAME STATE\nubuntu running ubuntu" }],
    ["the containers cannot be listed", { psFails: true }],
  ] as const) {
    test(`left open when ${why}`, async () => {
      const m = mac(state);
      expect(await (await openOrbStack(m.options)).release()).toBe("left open");
      expect(m.closing()).toBe(false);
      expect(m.lines.join()).toContain("left it open");
    });
  }

  test("left open while another test is using it; a dead test's file does not count", async () => {
    await writeFile(join(dir, "200"), "");
    const busy = mac();
    expect(await (await openOrbStack({ ...busy.options, alive: (p) => p === 200 })).release()).toBe("left open");
    expect(busy.closing()).toBe(false);
    expect(await (await openOrbStack(mac().options)).release()).toBe("closed");
  });

  test("says so when it will not close", async () => {
    const m = mac({ stopWorks: false });
    expect(await (await openOrbStack(m.options)).release()).toBe("left open");
    expect(m.lines.join()).toContain("could not close it");
  });

  test("does nothing off a Mac or with podman, and closes only once", async () => {
    for (const o of [{ platform: "linux" }, { platform: "win32" }, { docker: "podman" }]) {
      const m = mac();
      expect(await (await openOrbStack({ ...m.options, ...o })).release()).toBe("nothing to do");
      expect(m.calls).toEqual([]);
    }
    const m = mac();
    const w = await openOrbStack(m.options);
    expect(await w.release()).toBe("closed");
    m.s.engine = true;
    expect(await w.release()).toBe("nothing to do");
  });
});
