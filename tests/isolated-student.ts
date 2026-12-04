import { execFile, spawn } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { chromium } from "playwright";

const image = "mcr.microsoft.com/playwright:v1.65.2-noble";
const cdpPort = 9222;

const docker = (...args: string[]) => promisify(execFile)("docker", args);

export async function isolatedStudent(ingress: string, site: string) {
  const name = "lessonfare-student-" + crypto.randomUUID().slice(0, 8);
  const resolver = "MAP " + new URL(site).hostname + " " + ingress + ", MAP fiber-hub.geiser.cloud " + ingress;
  const chrome = [
    "--headless", "--no-sandbox", "--disable-dev-shm-usage",
    "--remote-debugging-port=" + cdpPort, "--remote-debugging-address=127.0.0.1",
    "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required",
    "--user-data-dir=/tmp/lessonfare-browser", "--host-resolver-rules=" + resolver, "about:blank",
  ];
  await docker("run", "-d", "--init", "--name", name, "--memory", "1200m", "--cpus", "1", image, "bash", "-c",
    'exec "$(find /ms-playwright -type f -name chrome | head -1)" "$@"', "chromium", ...chrome);

  const proxy = createServer(socket => {
    // Docker exec reaches the process even when the browser's VM link is
    // detached. The debugging port stays on the container's loopback.
    const stream = spawn("docker", ["exec", "-i", name, "node", "-e",
      `const peer = require("net").createConnection(${cdpPort}, "127.0.0.1");
      peer.on("error", () => process.exit(1)); process.stdin.pipe(peer); peer.pipe(process.stdout);`],
    { stdio: ["pipe", "pipe", "ignore"] });
    stream.stdin.on("error", () => socket.destroy());
    socket.on("close", () => { stream.kill(); });
    socket.on("error", () => { stream.kill(); });
    socket.pipe(stream.stdin);
    stream.stdout.pipe(socket);
  });
  try {
    await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Could not open the local browser control socket.");
    const url = "http://127.0.0.1:" + address.port;
    const until = Date.now() + 30_000;
    while (Date.now() < until) {
      const ready = await fetch(url + "/json/version", { signal: AbortSignal.timeout(3_000) })
        .then(response => response.ok, () => false);
      if (ready) break;
      await sleep(500);
    }
    const browser = await chromium.connectOverCDP(url, { timeout: 15_000 });
    let cut = false;
    return {
      browser,
      async cut() {
        await docker("network", "disconnect", "bridge", name);
        cut = true;
      },
      async restore() {
        if (!cut) return;
        await docker("network", "connect", "bridge", name);
        cut = false;
      },
      async close() {
        await browser.close().catch(() => undefined);
        proxy.close();
        await docker("rm", "-f", name);
      },
    };
  } catch (error) {
    proxy.close();
    await docker("rm", "-f", name).catch(() => undefined);
    throw error;
  }
}
