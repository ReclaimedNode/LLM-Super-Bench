import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchOrbStack } from "../../src/quality/orbstack.ts";
import type { OrbStackOptions } from "../../src/quality/orbstack.ts";

let dir = "";
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "slb-orb-test-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

/** A Mac with OrbStack on it, as far as these commands can tell. */
function mac(start: { open: boolean; os?: string; containers?: string; machines?: string; quitWorks?: boolean; stopWorks?: boolean; psFails?: boolean; pgrepFails?: boolean }) {
  const s = { os: "OrbStack", containers: "", machines: "NAME  STATE  DISTRO", quitWorks: true, stopWorks: true, psFails: false, pgrepFails: false, ...start };
  const calls: string[] = [];
  const lines: string[] = [];
  const options: OrbStackOptions = {
    platform: "darwin", claimsDir: dir, pid: 100, alive: () => false, waitMs: 5, pollMs: 1, log: (l) => lines.push(l),
    run: async (cmd) => {
      const c = cmd.join(" ");
      calls.push(c);
      if (c.startsWith("pgrep")) return { code: s.pgrepFails ? 127 : s.open ? 0 : 1, out: "" };
      if (c.startsWith("docker info")) return { code: 0, out: s.os };
      if (c === "docker ps -q") return { code: s.psFails ? 1 : 0, out: s.containers };
      if (c === "orb list") return { code: 0, out: s.machines };
      if (c.startsWith("osascript")) { if (s.quitWorks) s.open = false; return { code: 0, out: "" }; }
      if (c === "orb stop") { if (s.stopWorks) s.open = false; return { code: 0, out: "" }; }
      throw new Error(`unexpected command: ${c}`);
    },
  };
  const quit = () => calls.some((c) => c.startsWith("osascript") || c === "orb stop");
  return { s, calls, lines, options, quit };
}

describe("closing OrbStack after a test that uses Docker", () => {
  test("closed when the test started it and nothing is using it", async () => {
    const m = mac({ open: false });
    const w = await watchOrbStack(m.options);
    m.s.open = true;
    expect(await w.release()).toBe("closed");
    expect(m.s.open).toBe(false);
    expect(m.calls).not.toContain("orb stop");
    expect(await readdir(dir)).toEqual([]);
  });

  test("looking beforehand uses only pgrep, since docker and orb would start it", async () => {
    const m = mac({ open: false });
    await watchOrbStack(m.options);
    expect(m.calls.every((c) => c.startsWith("pgrep"))).toBe(true);
  });

  test("left alone when it was open before", async () => {
    const m = mac({ open: true });
    expect(await (await watchOrbStack(m.options)).release()).toBe("nothing to do");
    expect(m.quit()).toBe(false);
  });

  test("never started: docker is not asked anything, which would start it", async () => {
    const m = mac({ open: false });
    expect(await (await watchOrbStack(m.options)).release()).toBe("nothing to do");
    expect(m.calls.every((c) => c.startsWith("pgrep"))).toBe(true);
  });

  for (const [why, state] of [
    ["a container is running", { containers: "abc123" }],
    ["a Linux machine is running", { machines: "NAME STATE\nubuntu running ubuntu" }],
    ["the containers cannot be listed", { psFails: true }],
  ] as const) {
    test(`left open when ${why}`, async () => {
      const m = mac({ open: false, ...state });
      const w = await watchOrbStack(m.options);
      m.s.open = true;
      expect(await w.release()).toBe("left open");
      expect(m.quit()).toBe(false);
      expect(m.lines.join()).toContain("left it open");
    });
  }

  test("left open while another test is using it; a dead test's file does not count", async () => {
    await writeFile(join(dir, "200"), "");
    const busy = mac({ open: false });
    const w = await watchOrbStack({ ...busy.options, alive: (p) => p === 200 });
    busy.s.open = true;
    expect(await w.release()).toBe("left open");
    expect(busy.quit()).toBe(false);

    const alone = mac({ open: false });
    const w2 = await watchOrbStack(alone.options);
    alone.s.open = true;
    expect(await w2.release()).toBe("closed");
  });

  test("left alone when docker is another program's, or pgrep cannot say", async () => {
    const desktop = mac({ open: false, os: "Docker Desktop" });
    const w = await watchOrbStack(desktop.options);
    desktop.s.open = true;
    expect(await w.release()).toBe("nothing to do");
    expect(desktop.quit()).toBe(false);

    const unknown = mac({ open: false, pgrepFails: true });
    const w2 = await watchOrbStack(unknown.options);
    unknown.s.pgrepFails = false;
    unknown.s.open = true;
    expect(await w2.release()).toBe("nothing to do");
    expect(unknown.quit()).toBe(false);
  });

  test("the engine without the app is stopped with orb stop, and a failure is said", async () => {
    const m = mac({ open: false, quitWorks: false });
    const w = await watchOrbStack(m.options);
    m.s.open = true;
    expect(await w.release()).toBe("closed");
    expect(m.calls).toContain("orb stop");

    const stuck = mac({ open: false, quitWorks: false, stopWorks: false });
    const w2 = await watchOrbStack(stuck.options);
    stuck.s.open = true;
    expect(await w2.release()).toBe("left open");
    expect(stuck.lines.join()).toContain("could not close it");
  });

  test("does nothing off a Mac or with podman, and only once", async () => {
    for (const o of [{ platform: "linux" }, { platform: "win32" }, { docker: "podman" }]) {
      const m = mac({ open: false });
      expect(await (await watchOrbStack({ ...m.options, ...o })).release()).toBe("nothing to do");
      expect(m.calls).toEqual([]);
    }
    const m = mac({ open: false });
    const w = await watchOrbStack(m.options);
    m.s.open = true;
    expect(await w.release()).toBe("closed");
    m.s.open = true;
    expect(await w.release()).toBe("nothing to do");
  });
});
