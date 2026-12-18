/**
 * `bun start` -- the one command. Starts the page and opens it in the browser, on macOS, Windows and Linux alike.
 * Everything else (machines, settings, races, sweeps, the methodology, downloads, updates) is done on the page.
 *
 * With no RACE_PASSWORD the page answers this computer only, and everything on it can be changed: nobody else can
 * reach it. With RACE_PASSWORD set it answers the whole network, as `bun run race` does, and asks for the password.
 *
 *   bun start
 *   bun start --no-open        start it without opening a browser
 */

const password = (process.env.RACE_PASSWORD ?? "").trim();
if (password === "") process.env.LSB_LOCAL = "1";

import { openCommand } from "./jobs.ts";

const { server } = await import("./server.ts");
const url = `http://localhost:${server.port}`;

if (!process.argv.includes("--no-open") && !process.env.LSB_NO_OPEN) {
  try {
    Bun.spawn(openCommand(process.platform, url), { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  } catch {
    /* no browser to open (a server with no desktop): the address is printed above */
  }
}
console.log(password === ""
  ? `  Open ${url} in a browser on this computer. Only this computer can reach it.\n  To use it from other computers, start it with a password: RACE_PASSWORD='something-long' bun start\n  Leave this window open while you use it.`
  : `  Open ${url}, or this computer's address on port ${server.port} from another one. Leave this window open.`);
