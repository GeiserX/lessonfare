import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  channelsFor, creditEnabled, fundingChannelsFor, grant, grantStatus, hubRpc, openChannel,
  prepareFunding, rebroadcast, sendCredit, walletContribution, type Channel,
} from "./hub.ts";
import { type Account, db } from "./store.ts";

const budget = {
  initialGrantsPerAccount: 1,
  recoveryGrantsPerAccount: 1,
  topUpsPerAccountPerDay: 3,
  grantsPerIpPerDay: 20,
  creditsPerIpPerDay: 40,
  grantsPerDay: 100,
  creditsPerDay: 200,
  judgeGrantsPerDay: 60,
  judgeCreditsPerDay: 120,
  openingsPerIpPerDay: 30,
  openingsPerDay: 150,
  judgeOpeningsPerDay: 80,
};
const judgeCodeFile = process.env.LESSONFARE_JUDGE_CODE_FILE;
const judgeCode = judgeCodeFile ? (await Bun.file(judgeCodeFile).text()).trim() : "";
const hash = (value: string) => createHash("sha256").update(value).digest();
const waitingForInit = new Map<string, number>();
let startingChannels = 0;
let queue = Promise.resolve();

type Kind = "initial" | "recovery" | "credit" | "topup";
type Sponsor = { id: string; tx_hash: string | null; signed_tx: string | null; status: string };

db.exec(`
  CREATE TABLE IF NOT EXISTS opening (
    pubkey TEXT PRIMARY KEY REFERENCES account(pubkey),
    id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    contribution TEXT NOT NULL DEFAULT '0x2540be400'
  );
  CREATE TABLE IF NOT EXISTS judge_account (
    pubkey TEXT PRIMARY KEY REFERENCES account(pubkey)
  );
  CREATE TABLE IF NOT EXISTS channel_budget (
    pubkey TEXT NOT NULL REFERENCES account(pubkey),
    day INTEGER NOT NULL,
    ip_hash TEXT NOT NULL,
    pool TEXT NOT NULL,
    PRIMARY KEY (pubkey, day)
  );
`);
const sponsorColumns = db.query<{ name: string }, []>("PRAGMA table_info(sponsor)").all();
if (!sponsorColumns.some(column => column.name === "pool")) {
  db.exec("ALTER TABLE sponsor ADD COLUMN pool TEXT NOT NULL DEFAULT 'public'");
}
const openingColumns = db.query<{ name: string }, []>("PRAGMA table_info(opening)").all();
if (!openingColumns.some(column => column.name === "contribution")) {
  db.exec("ALTER TABLE opening ADD COLUMN contribution TEXT NOT NULL DEFAULT '0x2540be400'");
}

export function redeemJudgeCode(account: Account, code: unknown) {
  if (typeof code !== "string" || code.length > 128 || !judgeCode ||
      !timingSafeEqual(hash(code.trim()), hash(judgeCode))) {
    throw new CreditError("Check your judge code and try again.");
  }
  db.query("INSERT OR IGNORE INTO judge_account(pubkey) VALUES (?)").run(account.pubkey);
}

function fundingPool(pubkey: string) {
  return db.query("SELECT 1 FROM judge_account WHERE pubkey = ?").get(pubkey) ? "judge" : "public";
}

function quotaDay(ip: string) {
  const now = Date.now();
  const day = now - now % 86_400_000;
  return { now, day, ipHash: hash(String(day) + ":" + ip).toString("hex") };
}

function reserveChannel(pubkey: string, ip: string) {
  const { day, ipHash } = quotaDay(ip);
  const pool = fundingPool(pubkey);
  if (db.query("SELECT 1 FROM channel_budget WHERE pubkey = ? AND day = ?").get(pubkey, day)) return;
  const { total, source } = db.query<{ total: number; source: number }, [string, number, string]>(`
    SELECT count(*) AS total, coalesce(sum(ip_hash = ?), 0) AS source
    FROM channel_budget WHERE day = ? AND pool = ?
  `).get(ipHash, day, pool)!;
  if (pool === "judge" ? total >= budget.judgeOpeningsPerDay
      : total >= budget.openingsPerDay || source >= budget.openingsPerIpPerDay) {
    throw new CreditError("The payment account limit for today has been reached.", "opening_limit");
  }
  db.query("INSERT INTO channel_budget(pubkey, day, ip_hash, pool) VALUES (?, ?, ?, ?)")
    .run(pubkey, day, ipHash, pool);
}

function reserve(account: Account, ip: string, kind: Kind) {
  const { now, day, ipHash } = quotaDay(ip);
  const pool = fundingPool(account.pubkey);
  const judge = pool === "judge";
  const coins = kind === "initial" || kind === "recovery";
  const total = db.query<{ total: number; source: number }, [string, number, number, string]>(`
    SELECT count(*) AS total, coalesce(sum(CASE WHEN ip_hash=? THEN 1 ELSE 0 END), 0) AS source
    FROM sponsor WHERE funded_at >= ? AND (kind IN ('initial', 'recovery')) = ? AND pool = ?
  `).get(ipHash, day, Number(coins), pool)!;
  const limit = {
    initial: budget.initialGrantsPerAccount,
    recovery: budget.recoveryGrantsPerAccount,
    credit: 1,
    topup: budget.topUpsPerAccountPerDay,
  }[kind];

  const previous = db.query<{ count: number }, [string, string, number]>(`
    SELECT count(*) AS count FROM sponsor WHERE pubkey = ? AND kind = ? AND funded_at >= ?
  `).get(account.pubkey, kind, kind === "topup" ? day : 0)!;
  const dailyLimit = judge
    ? (coins ? budget.judgeGrantsPerDay : budget.judgeCreditsPerDay)
    : (coins ? budget.grantsPerDay : budget.creditsPerDay);
  const ipLimit = coins ? budget.grantsPerIpPerDay : budget.creditsPerIpPerDay;
  if (previous.count >= limit || total.total >= dailyLimit || (!judge && total.source >= ipLimit)) {
    if (coins) throw new CreditError("Automatic test funds are unavailable for this account.", "funding_required");
    throw new CreditError("The demo credit limit has been reached for today.");
  }

  const id = randomUUID();
  db.query("INSERT INTO sponsor(id, pubkey, ip_hash, kind, funded_at, pool) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, account.pubkey, ipHash, kind, now, pool);
  return id;
}

export class CreditError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

async function releaseStalledFunding(pubkey: string, channels: Channel[]) {
  const channel = channels.find(row => ["NegotiatingFunding", "CollaboratingFundingTx"].includes(row.state.state_name));
  if (!channel || Date.now() - Number(channel.created_at) < 75_000) return false;
  // A negotiated transaction can have an outpoint before either wallet signs.
  if (channel.channel_outpoint) {
    const status = await grantStatus(channel.channel_outpoint.slice(0, 66));
    if (status && status !== "unknown" && status !== "rejected") return false;
  }
  await hubRpc("abandon_channel", { channel_id: channel.channel_id });
  db.query("DELETE FROM opening WHERE pubkey = ?").run(pubkey);
  return true;
}

const openingRequests = new Map<string, ReturnType<typeof openAccountChannel>>();

export function requestChannel(account: Account, ip: string) {
  const pending = openingRequests.get(account.pubkey);
  if (pending) return pending;
  const next = openAccountChannel(account, ip).finally(() => openingRequests.delete(account.pubkey));
  openingRequests.set(account.pubkey, next);
  return next;
}

async function openAccountChannel(account: Account, ip: string) {
  const channels = await fundingChannelsFor(account.pubkey);
  const ready = channels.find(channel => channel.state.state_name === "ChannelReady");
  const closed = channels.some(channel => /UNCOOPERATIVE|WAITING_ONCHAIN/i.test(
    JSON.stringify(channel.state),
  ));
  if (ready) {
    waitingForInit.delete(account.pubkey);
    db.query("DELETE FROM opening WHERE pubkey = ?").run(account.pubkey);
    return { phase: "ready", closed, balance: Number(BigInt(ready.remote_balance)) };
  }
  if (channels.some(channel => channel.state.state_name === "ShuttingDown")) {
    return { phase: "opening", closed };
  }

  const funding = prepareFunding(account.funding_key);
  if (!creditEnabled()) throw new CreditError("New payment accounts are unavailable right now.");
  const pending = db.query<{ id: string; created_at: number; contribution: string }, [string]>(
    "SELECT id, created_at, contribution FROM opening WHERE pubkey = ?",
  ).get(account.pubkey);
  const latestFailure = pending && channels.find(channel =>
    Number(channel.created_at) >= pending.created_at - 3_000 &&
    /FUNDING_ABORTED/i.test(channel.state.state_flags ?? ""));

  const negotiating = channels.find(channel => /awaiting|negotiating|funding|signing/i.test(
    channel.state.state_name,
  ));
  if (await releaseStalledFunding(account.pubkey, channels)) return { phase: "connecting", closed };

  if (pending && !latestFailure && Date.now() - pending.created_at < 180_000) {
    return { phase: "accept", temporaryId: pending.id, contribution: pending.contribution, closed };
  }
  if (negotiating) return { phase: "opening", closed };

  if (pending) {
    await hubRpc("abandon_channel", { channel_id: pending.id }).catch(() => undefined);
    db.query("DELETE FROM opening WHERE pubkey = ?").run(account.pubkey);
    if (latestFailure?.failure_detail?.includes("capacity not enough")) {
      return { phase: "opening", closed };
    }
  }

  const existing = db.query<Sponsor, [string]>(`
    SELECT id, tx_hash, signed_tx, status FROM sponsor WHERE pubkey = ?
    AND kind IN ('initial', 'recovery') AND status IN ('reserved', 'broadcast')
    ORDER BY funded_at DESC LIMIT 1
  `).get(account.pubkey);
  if (existing?.tx_hash) {
    const status = await grantStatus(existing.tx_hash);
    if (status === "rejected") {
      db.query("UPDATE sponsor SET status = 'reserved', tx_hash = NULL, signed_tx = NULL WHERE id = ?")
        .run(existing.id);
    } else if (status === "committed") {
      db.query("UPDATE sponsor SET status = 'complete', signed_tx = NULL WHERE id = ?").run(existing.id);
    } else {
      if ((!status || status === "unknown") && existing.signed_tx) {
        await rebroadcast(existing.signed_tx).catch(() => undefined);
      }
      return { phase: "funding", closed };
    }
  }

  const contribution = await walletContribution(funding);
  if (contribution) {
    // An abandoned tab may leave the hub's spendable input reserved.
    const stale = db.query<{ pubkey: string }, [number, string]>(`
      SELECT pubkey FROM opening WHERE created_at < ? AND pubkey != ?
    `).all(Date.now() - 75_000, account.pubkey);
    for (const { pubkey } of stale) {
      if (openingRequests.has(pubkey)) continue;
      const other = await fundingChannelsFor(pubkey);
      if (!await releaseStalledFunding(pubkey, other) &&
          !other.some(row => /negotiating|collaborating|signing|awaiting/i.test(row.state.state_name))) {
        db.query("DELETE FROM opening WHERE pubkey = ?").run(pubkey);
      }
    }
    // Give the hub time to broadcast each funding transaction before the
    // next browser tries to use the same spendable inputs.
    const recent = db.query<{ count: number }, [number]>(
      "SELECT count(*) AS count FROM opening WHERE created_at > ?",
    ).get(Date.now() - 20_000)!.count;
    if (recent + startingChannels >= 2) return { phase: "opening", closed };
    reserveChannel(account.pubkey, ip);
    let result: Awaited<ReturnType<typeof openChannel>>;
    startingChannels++;
    try {
      result = await openChannel(account.pubkey);
      waitingForInit.delete(account.pubkey);
    } catch (error) {
      if (!/waiting for peer to send Init message/i.test(String(error))) throw error;
      const now = Date.now();
      for (const [key, at] of waitingForInit) {
        if (now - at > 30_000) waitingForInit.delete(key);
      }
      const since = waitingForInit.get(account.pubkey);
      if (since === undefined) waitingForInit.set(account.pubkey, now);
      if (since === undefined || now - since < 4_000) return { phase: "connecting", closed };
      waitingForInit.set(account.pubkey, now);
      await hubRpc("disconnect_peer", { pubkey: account.pubkey }).catch(disconnectError => {
        console.warn("Payment account handshake reset:", String(disconnectError));
      });
      return { phase: "reconnect", closed };
    } finally {
      startingChannels--;
    }
    db.query("INSERT INTO opening(pubkey, id, created_at, contribution) VALUES (?, ?, ?, ?)")
      .run(account.pubkey, result.temporary_channel_id, Date.now(), contribution);
    return { phase: "accept", temporaryId: result.temporary_channel_id, contribution, closed };
  }

  const sponsor = db.query("SELECT 1 FROM sponsor WHERE pubkey = ? AND kind = 'initial' AND status = 'complete'")
    .get(account.pubkey);
  // Before the first channel, a confirmed grant still belongs to this passkey.
  // Wait for the indexer to show it rather than sending another grant.
  const previouslyFunded = channels.some(channel =>
    /COOPERATIVE|WAITING_ONCHAIN/i.test(channel.state.state_flags ?? ""));
  if (sponsor && !previouslyFunded) return { phase: "funding", closed };
  reserveChannel(account.pubkey, ip);
  await serialized(async () => {
    const id = existing?.id ?? reserve(account, ip, closed || sponsor ? "recovery" : "initial");
    await grant(funding, (hash, tx) => {
      db.query("UPDATE sponsor SET tx_hash = ?, signed_tx = ?, status = 'broadcast' WHERE id = ?")
        .run(hash, tx, id);
    });
  });
  return { phase: "funding", closed };
}

export function requestCredit(account: Account, ip: string, topUp: boolean) {
  return serialized(async () => {
    const channel = (await channelsFor(account.pubkey)).find(row => row.state.state_name === "ChannelReady");
    if (!channel) throw new CreditError("Wait for your payment account to finish opening.");
    if (!creditEnabled()) throw new CreditError("Demo credit is unavailable right now.");
    const kind = topUp ? "topup" : "credit";
    const latest = db.query<Sponsor, [string]>(`
      SELECT id, tx_hash, signed_tx, status FROM sponsor WHERE pubkey = ?
      AND kind IN ('credit', 'topup') ORDER BY funded_at DESC LIMIT 1
    `).get(account.pubkey);
    if (latest?.status === "reserved") {
      return { phase: "pending" };
    }
    if (latest?.tx_hash && latest.status === "broadcast") {
      const payment = await hubRpc<{ status: string }>("get_payment", { payment_hash: latest.tx_hash });
      const status = payment.status.toLowerCase();
      if (status !== "success" && status !== "failed") return { phase: "pending" };
      db.query("UPDATE sponsor SET status = ? WHERE id = ?")
        .run(status === "success" ? "complete" : "failed", latest.id);
      return { phase: status === "success" ? "complete" : "failed" };
    }
    if (!topUp && latest && latest.status === "complete") return { phase: "complete" };

    if (Number(channel.remote_balance) >= 2 * 100_000_000) {
      if (!topUp) return { phase: "complete" };
      throw new CreditError("You can add demo credit when your balance falls below 2 CKB.");
    }

    const id = reserve(account, ip, kind);
    const payment = await sendCredit(account.pubkey);
    db.query("UPDATE sponsor SET tx_hash = ?, status = 'broadcast' WHERE id = ?")
      .run(payment.payment_hash, id);
    return { phase: "pending" };
  });
}

export function serialized<T>(operation: () => Promise<T>) {
  const next = queue.then(operation);
  queue = next.then(() => undefined, () => undefined);
  return next;
}
