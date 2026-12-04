import { serialized } from "./credit.ts";
import { channelsFor, fundingBalances, hubFundingScript, hubRpc, type Channel } from "./hub.ts";
import { available, current } from "./lessons.ts";
import { BASE } from "./protocol.ts";
import { db, findTutor } from "./store.ts";

const hour = 3_600_000;
const faucet = "https://faucet-api.nervos.org/claim_events";
const low = 5_000n * BigInt(BASE);
const faucetUntil = Date.parse(process.env.LESSONFARE_FAUCET_UNTIL ?? "");
let running = false;

async function reapIdleChannels() {
  const [{ channels }, { peers }] = await Promise.all([
    hubRpc<{ channels: Channel[] }>("list_channels", { include_closed: false }),
    hubRpc<{ peers: { pubkey: string }[] }>("list_peers"),
  ]);
  const connected = new Set(peers.map(peer => peer.pubkey));
  for (const channel of channels) {
    if (channel.state.state_name !== "ChannelReady" || channel.pending_tlcs.length ||
        channel.funding_udt_type_script || Date.now() - Number(channel.created_at) < 2 * hour) continue;
    const key = channel.pubkey;
    const account = db.query<{ last_seen: number }, [string]>(
      "SELECT last_seen FROM account WHERE pubkey = ?",
    ).get(key);
    if (!account || current(key) || (findTutor(key)?.card.available && available(key))) continue;
    const lastLesson = db.query<{ last: number | null }, [string, string]>(
      "SELECT max(ended_at) AS last FROM lesson WHERE tutor_key = ? OR student_key = ?",
    ).get(key, key)?.last ?? 0;
    const now = Date.now();
    if (now - lastLesson < 2 * hour) continue;
    const force = !connected.has(key);
    if (force && now - account.last_seen < 24 * hour) continue;
    try {
      await serialized(async () => {
        if (current(key) || (force && available(key))) return;
        const latest = (await channelsFor(key)).find(row => row.channel_id === channel.channel_id);
        if (latest?.state.state_name !== "ChannelReady" || latest.pending_tlcs.length || current(key)) return;
        await hubRpc("shutdown_channel", force ? { channel_id: channel.channel_id, force } : {
          channel_id: channel.channel_id, force, close_script: await hubFundingScript(), fee_rate: "0x3e8",
        });
        console.info("LessonFare idle channel close started", { id: channel.channel_id, force });
      });
    } catch (error) {
      console.warn("LessonFare idle channel close deferred", channel.channel_id, String(error));
    }
  }
}

type FaucetEvent = { attributes?: { txStatus?: string; createdAt?: string } };

async function refillIfNeeded() {
  for (const { wallet, address, balance } of await fundingBalances()) {
    console.info("LessonFare spendable CKB", { wallet, ckb: Number(balance / BigInt(BASE)) });
    if (balance >= low) continue;
    console.warn("LessonFare low CKB balance", { wallet, ckb: Number(balance / BigInt(BASE)), threshold: 5_000 });
    if (!(Date.now() < faucetUntil)) continue;
    const last = db.query<{ attempted_at: number }, [string]>(
      "SELECT attempted_at FROM faucet_attempt WHERE address = ?",
    ).get(address)?.attempted_at ?? 0;
    if (Date.now() - last < 6 * hour) continue;

    const signal = AbortSignal.timeout(8_000);
    const history = await fetch(faucet + "/" + address, { signal });
    if (!history.ok && history.status !== 404) throw new Error("Faucet history returned HTTP " + history.status);
    if (history.ok) {
      const body = await history.json();
      const events: FaucetEvent[] = body.data ?? body.claimEvents?.data ?? [];
      if (events.some(event => event.attributes?.txStatus === "pending")) continue;
      if (events.some(event => event.attributes?.txStatus === "committed" &&
          Date.now() - Date.parse(event.attributes.createdAt ?? "") < hour)) continue;
    }

    db.query("INSERT OR REPLACE INTO faucet_attempt(address, attempted_at) VALUES (?, ?)").run(address, Date.now());
    const claim = await fetch(faucet, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://faucet.nervos.org" },
      body: JSON.stringify({ claim_event: { address_hash: address, amount: "100000" } }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!claim.ok) {
      console.warn("LessonFare faucet top-up deferred", { wallet, status: claim.status });
      continue;
    }
    const body = await claim.json();
    console.info("LessonFare faucet top-up requested", { wallet, claim: body.data?.id ?? body.claimEvent?.data?.id });
  }
}

async function maintain() {
  if (running) return;
  running = true;
  try {
    const results = await Promise.allSettled([refillIfNeeded(), reapIdleChannels()]);
    for (const result of results) {
      if (result.status === "rejected") console.warn("LessonFare maintenance could not finish", String(result.reason));
    }
  } finally {
    running = false;
  }
}

export function startMaintenance() {
  if (!process.env.LESSONFARE_MAINTENANCE) return;
  db.exec("CREATE TABLE IF NOT EXISTS faucet_attempt (address TEXT PRIMARY KEY, attempted_at INTEGER NOT NULL)");
  setTimeout(maintain, 10_000).unref();
  setInterval(maintain, 15 * 60_000).unref();
}
