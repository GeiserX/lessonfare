import type { ServerWebSocket } from "bun";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { HEARTBEAT_MS, mayStartTick, TICK_MS } from "../../src/heartbeat.ts";
import type { BrowserWallet } from "../../web/fiber.ts";

const ssh = promisify(execFile);
const serverHost = process.env.LESSONFARE_HUB_SSH ?? "operator@fiber-host.example";
const hubHost = "fiber-hub.geiser.cloud";
const hubPeer = "QmUJ2vBhXKcwUKX2utNZBi9HYVPgFrhr8vxLNqp7UjuBtS";
const hubKey = "02af25104b8074615556d81f48be55f3f19a9073f69477c492c378cd012744cfa5";
const assetRoot = join(process.cwd(), "dist/outages");
const readOutageFile = (name: string) => Bun.file(join(assetRoot, name));
const amount = "0xf4240";
const paymentLimit = { max_fee_rate: "0x19", max_fee_amount: "0x61a8", timeout: "0x4" };
const sha = (value: unknown) => {
  if (typeof value !== "string" || !/^0x[a-f0-9]{64}$/.test(value)) throw new Error("Invalid hash");
  return value;
};
const pubkey = (value: string) => {
  if (!/^(02|03)[a-f0-9]{64}$/.test(value)) throw new Error("Invalid test peer");
  return value;
};

type Channel = {
  channel_id: string;
  state: { state_name: string; state_flags?: string };
  offered_tlc_balance: string;
  received_tlc_balance: string;
  local_balance: string;
};

async function fnn<T>(...args: string[]) {
  for (const arg of args) if (!/^[\w-]+$/.test(arg)) throw new Error("Unexpected CLI argument");
  const { stdout } = await ssh(
    "ssh",
    ["-o", "BatchMode=yes", serverHost, "docker", "exec", "fiber-hub",
      "fnn-cli", "--raw-data", "-o", "json", ...args],
    { timeout: 12_000 },
  );
  return (stdout.trim() ? JSON.parse(stdout) : null) as T;
}

function fiberRelay() {
  type Bridge = { upstream?: WebSocket; waiting: Uint8Array<ArrayBuffer>[] };
  type Downstream = ServerWebSocket<Bridge>;
  const sockets = new Set<Downstream>();
  let available = true;
  let live: Downstream | undefined;
  const server = Bun.serve<Bridge>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (available && server.upgrade(request, { data: { waiting: [] } })) return;
      return new Response(null, { status: 503 });
    },
    websocket: {
      idleTimeout: 120,
      open(socket) {
        sockets.add(socket);
        const upstream = socket.data.upstream = new WebSocket("wss://" + hubHost + "/");
        upstream.binaryType = "arraybuffer";
        upstream.onopen = () => {
          live = socket;
          for (const frame of socket.data.waiting.splice(0)) upstream.send(frame);
        };
        upstream.onmessage = event => socket.send(event.data);
        upstream.onclose = () => socket.close();
        upstream.onerror = () => socket.close();
      },
      message(socket, frame) {
        const upstream = socket.data.upstream;
        if (upstream?.readyState === WebSocket.OPEN) {
          upstream.send(frame);
        } else if (socket.data.waiting.length < 25) {
          socket.data.waiting.push(Uint8Array.from(Buffer.from(frame)));
        } else {
          socket.close();
        }
      },
      close(socket) {
        sockets.delete(socket);
        if (live === socket) live = undefined;
        socket.data.upstream?.close();
      },
    },
  });
  return {
    port: server.port,
    cut() {
      available = false;
      live = undefined;
      for (const socket of sockets) {
        socket.data.upstream?.close();
        socket.close();
      }
    },
    restore() { available = true; },
    connected: () => Boolean(live),
    stop() { server.stop(true); },
  };
}

async function waitFor<T>(fn: () => Promise<T | false>, maxMs = 180_000): Promise<T> {
  const expires = performance.now() + maxMs;
  do {
    const result = await fn();
    if (result !== false) return result;
    await Bun.sleep(250);
  } while (performance.now() < expires);
  throw new Error("Timed out waiting for Fiber");
}

const web = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const file = readOutageFile(path === "/" ? "tests/outages/index.html" : path);
    if (!await file.exists()) return new Response(null, { status: 404 });
    return new Response(file, { headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    } });
  },
});

const browser = await chromium.launch();
const studentRelay = fiberRelay();
const tutorRelay = fiberRelay();
const relays = [studentRelay, tutorRelay];

declare global { interface Window { wallet: Promise<BrowserWallet> } }
async function rpc<T>(page: Page, method: string, params?: Record<string, unknown>): Promise<T> {
  return page.evaluate(async ({ method, params }) => {
    return (await window.wallet).rpc<T>(method, params);
  }, { method, params });
}

async function open(relay: ReturnType<typeof fiberRelay>) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("pageerror", error => console.error("Browser", error.message));
  page.on("console", message => {
    const text = message.text();
    if (message.type() === "error" && !/no path found|Can.t find payment session/i.test(text)) {
      console.error("Browser", text.slice(0, 350));
    }
  });
  page.on("websocket", socket => console.log("WSS upgrade", socket.url()));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal",
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
      hasPrf: true, automaticPresenceSimulation: true,
    },
  });
  const multiaddr = "/ip4/127.0.0.1/tcp/" + relay.port + "/ws/p2p/" + hubPeer;
  await page.goto("http://localhost:" + web.port + "/?hub=" + encodeURIComponent(multiaddr));
  await page.getByRole("button").click();
  await page.waitForFunction(() => Boolean(window.wallet), { timeout: 5000 });
  const wallet = await page.evaluate(async () => {
    const { pubkey, address } = await Promise.race([window.wallet, new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Timed out starting the browser wallet")), 20_000))]);
    return { pubkey, address };
  });
  console.log("wallet opened", wallet.pubkey);
  return { page, ...wallet, multiaddr };
}

async function fund(address: string) {
  const url = "https://faucet-api.nervos.org/claim_events";
  let claimed = "";
  return waitFor(async () => {
    try {
      const response = await fetch(url + "/" + address, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) return false;
      const body = await response.json();
      const events = body?.data ?? body?.claimEvents?.data ?? [];
      const event = events.find((row: { id: string }) => !claimed || String(row.id) === claimed);
      if (event?.attributes?.txStatus === "committed") return sha(event.attributes.txHash);
      if (!event && !claimed) {
        const claim = await fetch(url, {
          method: "POST",
          signal: AbortSignal.timeout(8000),
          headers: { "Content-Type": "application/json", Origin: "https://faucet.nervos.org" },
          body: JSON.stringify({ claim_event: { address_hash: address, amount: "10000" } }),
        });
        if (!claim.ok) return false;
        const payload = await claim.json();
        const id = payload?.data?.id ?? payload?.claimEvent?.data?.id ?? payload?.id;
        if (/^\d+$/.test(id)) {
          claimed = String(id);
          console.log("faucet claim", claimed);
        }
      }
    } catch (error) {
      console.log("Retrying faucet:", (error as Error).message);
    }
    await Bun.sleep(2_750);
    return false;
  });
}

const getChannels = (key: string) => fnn<{ channels: Channel[] }>(
  "channel", "list_channels", "--pubkey", pubkey(key), "--include-closed", "true",
);

async function ready(wallet: Awaited<ReturnType<typeof open>>, fee: string) {
  const opened = await fnn<{ temporary_channel_id: string }>(
    "channel", "open_channel", "--pubkey", pubkey(wallet.pubkey),
    "--funding-amount", "50000000000", "--public", "true",
    "--tlc-fee-proportional-millionths", fee,
  );
  await rpc(wallet.page, "accept_channel", {
    temporary_channel_id: sha(opened.temporary_channel_id),
    funding_amount: "0x2540be400",
  });

  return waitFor(async () => {
    const local = await rpc<{ channels: Channel[] }>(wallet.page, "list_channels", { pubkey: hubKey });
    const channel = (await getChannels(wallet.pubkey)).channels.find(channel =>
      channel.state.state_name === "ChannelReady" &&
      local.channels.some(candidate => candidate.channel_id === channel.channel_id &&
        candidate.state.state_name === "ChannelReady"));
    if (channel) return channel.channel_id;
    await Bun.sleep(750);
    return false;
  });
}

async function onePayment(student: Page, tutor: Page, tutorKey: string, tutorChannel: string) {
  async function balance() {
    const { channels } = await rpc<{ channels: Channel[] }>(tutor, "list_channels", { pubkey: hubKey });
    const channel = channels.find(row => row.channel_id === tutorChannel);
    if (!channel) throw new Error("Tutor channel unavailable");
    return BigInt(channel.local_balance);
  }
  const previous = await balance();
  const start = performance.now();
  const { payment_hash } = await rpc<{ payment_hash: string }>(student, "send_payment", {
    target_pubkey: tutorKey,
    amount,
    keysend: true,
    ...paymentLimit,
  });
  let last = "";
  const payment = await waitFor(async () => {
    const status = await rpc<{ status: string; fee: string }>(student, "get_payment", { payment_hash });
    last = status.status;
    return /^(created|inflight)$/i.test(status.status) ? false : status;
  }, 7_500).catch(error => {
    throw new Error("Payment " + payment_hash + " ended observation in " + last, { cause: error });
  });
  const received = await waitFor(async () => (await balance()) - previous >= BigInt(amount) || false, 2_500);
  return { hash: payment_hash, payer: payment.status, receiver: received ? "Paid" : "Unconfirmed",
    fee: payment.fee, latencyMs: Math.round(performance.now() - start) };
}

async function startStudy() {
  const student = await open(studentRelay);
  await Bun.sleep(1000);
  const tutor = await open(tutorRelay);
  await waitFor(async () => {
    const { peers } = await fnn<{ peers: { pubkey: string }[] }>("peer", "list_peers");
    return [student.pubkey, tutor.pubkey].every(key => peers.some(peer => peer.pubkey === key));
  }, 15_000);
  const funding = [await fund(student.address), await fund(tutor.address)];
  console.log("funding", JSON.stringify(funding));
  const studentChannel = await ready(student, "1000");
  const tutorChannel = await ready(tutor, "20000");
  console.log("channels", studentChannel, tutorChannel);
  const credit = await fnn<{ payment_hash: string }>(
    "payment", "send_payment", "--target-pubkey", pubkey(student.pubkey),
    "--amount", "1000000000", "--keysend", "true", "--max-fee-rate", "25",
    "--max-fee-amount", "25000", "--timeout", "4",
  );
  await waitFor(async () => {
    const result = await fnn<{ status: string }>("payment", "get_payment", "--payment-hash", sha(credit.payment_hash));
    return /^success$/i.test(result.status) ? true : false;
  }, 10_000);
  await waitFor(async () => {
    try {
      await rpc(student.page, "send_payment", {
        target_pubkey: tutor.pubkey, amount, keysend: true, dry_run: true, ...paymentLimit,
      });
      return true;
    } catch {
      return false;
    }
  }, 90_000);

  const baselineCount = Number(process.env.LESSONFARE_BASELINE ?? 0);
  if (!Number.isInteger(baselineCount) || baselineCount < 0 || baselineCount > 500) {
    throw new Error("LESSONFARE_BASELINE must be between 0 and 500");
  }
  const outageCount = Number(process.env.LESSONFARE_DROPS ?? 20);
  if (!Number.isInteger(outageCount) || outageCount < 0 || outageCount > 20) {
    throw new Error("LESSONFARE_DROPS must be between 0 and 20");
  }

  let studentBeat = performance.now();
  let tutorBeat = studentBeat;
  const beat = setInterval(() => {
    const now = performance.now();
    if (studentRelay.connected()) studentBeat = now;
    if (tutorRelay.connected()) tutorBeat = now;
  }, HEARTBEAT_MS);
  const canPay = () => mayStartTick(performance.now(), studentBeat, tutorBeat,
    studentRelay.connected() && tutorRelay.connected());
  const samples = [];
  try {
    for (let sample = 0; sample < outageCount; sample++) {
      const duration = [5, 15, 30][sample % 3];
      const dropped = sample % 2 ? tutor : student;
      const relay = sample % 2 ? tutorRelay : studentRelay;
      const channel = sample % 2 ? tutorChannel : studentChannel;
      if (!canPay()) throw new Error("Positive control failed before cut");
      const before = await onePayment(student.page, tutor.page, tutor.pubkey, tutorChannel);
      if (!/^success$/i.test(before.payer) || !/^paid$/i.test(before.receiver)) {
        throw new Error("Payment was not confirmed on both sides " + JSON.stringify(before));
      }
      const beforeCut = (await getChannels(dropped.pubkey)).channels.find(row => row.channel_id === channel);
      if (!beforeCut) throw new Error("Test channel disappeared");
      const noTlcInFlight = [beforeCut.offered_tlc_balance, beforeCut.received_tlc_balance]
        .every(value => /^(0x)?0+$/.test(value));
      if (!noTlcInFlight) throw new Error("Prior payment still in flight");
      const start = performance.now();
      relay.cut();
      let blocked = 0;
      for (let tickAt = 500; tickAt < duration * 1_000; tickAt += TICK_MS) {
        await Bun.sleep(Math.max(0, start + tickAt - performance.now()));
        if (canPay()) throw new Error("Gate permitted a payment during the cut");
        blocked++;
      }
      await Bun.sleep(Math.max(0, start + duration * 1_000 - performance.now()));
      relay.restore();
      await waitFor(async () => {
        if (canPay()) return true;
        await rpc(dropped.page, "connect_peer", { address: dropped.multiaddr, save: true }).catch(() => undefined);
        await Bun.sleep(750);
        return false;
      }, 30_000);
      const afterCut = (await getChannels(dropped.pubkey)).channels.find(row => row.channel_id === channel);
      const after = await onePayment(student.page, tutor.page, tutor.pubkey, tutorChannel).catch(error => ({ error: String(error) }));
      const result = {
        sample: sample + 1, duration, dropped: dropped === student ? "student" : "tutor",
        channel, noTlcInFlight, blocked, state: afterCut?.state, before, after,
      };
      samples.push(result);
      console.log("sample", JSON.stringify(result));
      await Bun.write("test-results/outages.json", JSON.stringify({ funding, samples }, null, 2) + "\n");
      if (!("payer" in after) || !/^success$/i.test(after.payer) || !/^paid$/i.test(after.receiver)) break;
    }
    if (samples.length !== outageCount) throw new Error("Outage run stopped early");

    if (baselineCount) {
      const rows = [];
      for (let i = 0; i < baselineCount; i++) {
        if (!canPay()) throw new Error("The heartbeat gate stopped the latency run");
        const row = await onePayment(student.page, tutor.page, tutor.pubkey, tutorChannel);
        if (!/^success$/i.test(row.payer) || !/^paid$/i.test(row.receiver)) {
          throw new Error("Payment failed during the latency run: " + JSON.stringify(row));
        }
        rows.push(row);
        if (rows.length % 50 === 0 || rows.length === baselineCount) {
          const latency = rows.map(row => row.latencyMs).sort((a, b) => a - b);
          const p50 = latency[Math.ceil(latency.length * .5) - 1];
          const p95 = latency[Math.ceil(latency.length * .95) - 1];
          await Bun.write("test-results/baseline.json", JSON.stringify({ p50, p95, rows }, null, 2) + "\n");
          console.log("latency", JSON.stringify({ settled: rows.length, p50, p95 }));
        }
      }
    }
  } finally {
    clearInterval(beat);
    for (const [wallet, channel] of [[student, studentChannel], [tutor, tutorChannel]] as const) {
      try {
        await waitFor(async () => {
          const row = (await getChannels(wallet.pubkey)).channels.find(row => row.channel_id === channel);
          return Boolean(row && BigInt(row.offered_tlc_balance) === 0n && BigInt(row.received_tlc_balance) === 0n);
        }, 10_000);
        await fnn("channel", "shutdown_channel", "--channel-id", sha(channel), "--fee-rate", "1000");
        const settled = await waitFor(async () => {
          const row = (await getChannels(wallet.pubkey)).channels.find(row => row.channel_id === channel);
          if (row?.state.state_name === "Closed") return row;
          await Bun.sleep(1_750);
          return false;
        }, 120_000);
        console.log("shutdown", channel, JSON.stringify(settled.state));
      } catch (error) {
        console.error("shutdown", String(error));
      }
    }
  }
}

try {
  await Bun.$`mkdir -p test-results`;
  await startStudy();
} finally {
  await browser.close();
  relays.forEach(relay => relay.stop());
  web.stop(true);
}
