import type { ServerWebSocket } from "bun";
import { mayStartTick, PAY_AHEAD_MS, PAYMENT_GRACE_MS, STALE_AFTER_MS, TICK_MS } from "./heartbeat.ts";
import { channelsFor, HASH, hubRpc } from "./hub.ts";
import { tickAmount } from "./protocol.ts";
import {
  type Account, type LessonRow, type TickRow, currentInvoice, db, findLesson, findTutor,
  lessonView, roleFor, ticksFor, touchAccount,
} from "./store.ts";

export type SignalData = { key: string };
type Socket = ServerWebSocket<SignalData>;
type Beat = { at: number; rtc: boolean; wallet: boolean };
const clients = new Map<string, Socket>();
const hearts = new Map<string, Map<string, Beat>>();
const latest = new Map<string, { at: number; free: boolean; pause: boolean; outageAt: number | null }>();
const endAfterMs = 120_000;
const pendingForMs = 180_000;
const claims = new Set<string>();

function send(key: string, value: object) {
  clients.get(key)?.send(JSON.stringify(value));
}

function participants(row: LessonRow) {
  return [row.tutor_key, row.student_key];
}

function canPay(row: LessonRow, now: number) {
  const beats = hearts.get(row.id);
  const student = beats?.get(row.student_key);
  const tutor = beats?.get(row.tutor_key);
  return row.stage === "active" && !row.paused &&
    mayStartTick(now, student?.at ?? 0, tutor?.at ?? 0,
      Boolean(student?.rtc && tutor?.rtc && student.wallet && tutor.wallet &&
        clients.has(row.student_key) && clients.has(row.tutor_key)));
}

function peerOnline(row: LessonRow, key: string, now: number) {
  const peer = key === row.tutor_key ? row.student_key : row.tutor_key;
  const beat = hearts.get(row.id)?.get(peer);
  return Boolean(clients.has(peer) && beat?.rtc && now - beat.at < STALE_AFTER_MS);
}

function announce(row: LessonRow) {
  const now = Date.now();
  const connected = canPay(row, now);
  if (row.stage === "active" && !connected && row.paid_hold_at === null) {
    db.query("UPDATE lesson SET paid_hold_at = ? WHERE id = ?").run(now, row.id);
    row.paid_hold_at = now;
  } else if (connected && row.paid_hold_at !== null) {
    if (row.paid_until > row.paid_hold_at) row.paid_until += now - row.paid_hold_at;
    db.query("UPDATE lesson SET paid_until = ?, paid_hold_at = NULL WHERE id = ?").run(row.paid_until, row.id);
    row.paid_hold_at = null;
  }
  const lesson = lessonView(row, now);
  const invoice = currentInvoice(row.id);
  for (const key of participants(row)) {
    send(key, {
      type: "lesson",
      lesson,
      role: roleFor(row, key),
      peer: key === row.tutor_key ? row.student_key : row.tutor_key,
      invoice,
      connected,
      peerOnline: peerOnline(row, key, now),
      at: now,
    });
  }
}

function end(row: LessonRow, reason: string) {
  db.query("UPDATE lesson SET stage = 'ended', reason = ?, ended_at = ? WHERE id = ? AND stage != 'ended'")
    .run(reason, Date.now(), row.id);
  hearts.delete(row.id);
  latest.delete(row.id);
  announce(findLesson(row.id)!);
}

export function available(key: string) {
  return clients.has(key);
}

export function incoming(account: Account, handle: string, name: string) {
  const tutor = findTutor(handle, true);
  if (!tutor?.card.available || !available(tutor.pubkey) || tutor.pubkey === account.pubkey) return null;
  const exclude = db.query<LessonRow, [string, string, string, string]>(`
    SELECT * FROM lesson WHERE stage IN ('waiting', 'active')
    AND (tutor_key IN (?, ?) OR student_key IN (?, ?))
  `).get(tutor.pubkey, account.pubkey, tutor.pubkey, account.pubkey);
  if (exclude) {
    if (exclude.tutor_key === tutor.pubkey && exclude.student_key === account.pubkey) return lessonView(exclude);
    return null;
  }

  const prior = db.query<LessonRow, [string, string]>(`
    SELECT * FROM lesson WHERE tutor_key = ? AND student_key = ?
    AND free_left_ms < free_seconds * 1000 LIMIT 1
  `).get(tutor.pubkey, account.pubkey);
  const freeSeconds = prior ? 0 : tutor.card.freeMinutes * 60;
  const id = crypto.randomUUID();
  db.query(`
    INSERT INTO lesson(id, tutor_key, student_key, tutor_name, student_name, rate, free_seconds,
      free_left_ms, stage, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)
  `).run(id, tutor.pubkey, account.pubkey, tutor.card.name, name, tutor.card.rate,
    freeSeconds, freeSeconds * 1_000, Date.now());
  const row = findLesson(id)!;
  announce(row);
  return lessonView(row);
}

export function current(key: string) {
  return db.query<LessonRow, [string, string]>(`
    SELECT * FROM lesson WHERE stage IN ('waiting', 'active') AND (tutor_key = ? OR student_key = ?)
    ORDER BY requested_at DESC LIMIT 1
  `).get(key, key);
}

export function receipt(id: string) {
  const row = findLesson(id);
  if (row?.stage !== "ended") return null;
  return {
    ...lessonView(row),
    ticks: ticksFor(id).filter(tick => tick.sent_at !== null).map(tick => ({
      hash: tick.hash, sentAt: tick.sent_at, amount: tick.amount, fee: tick.fee,
      paid: tick.paid_at !== null, received: tick.received_at !== null, failed: tick.abandoned === 2,
      hubConfirmed: tick.hub_verified_at !== null,
    })),
  };
}

export function results(key: string) {
  return db.query<LessonRow, [string]>(`
    SELECT * FROM lesson WHERE tutor_key = ? AND stage = 'ended' AND started_at IS NOT NULL
    ORDER BY ended_at DESC LIMIT 100
  `).all(key).map(lessonView);
}

function confirm(row: LessonRow, payer: boolean, msg: Record<string, unknown>) {
  if (typeof msg.hash !== "string" || !HASH.test(msg.hash)) return;
  const tick = db.query<TickRow, [string, string]>(`
    SELECT * FROM tick WHERE hash = ? AND lesson_id = ? AND sent_at IS NOT NULL
  `).get(msg.hash, row.id);
  if (!tick) return;
  const fee = msg.fee;
  if (payer && (typeof fee !== "number" || !Number.isSafeInteger(fee) ||
      fee < 0 || fee > Math.ceil(tick.amount * 0.025))) return;
  const now = Date.now();
  const newlyConfirmed = payer ? tick.paid_at === null && tick.received_at !== null
    : tick.received_at === null && tick.paid_at !== null;

  db.transaction(() => {
    if (payer && tick.paid_at === null) {
      db.query("UPDATE tick SET paid_at = ?, fee = ? WHERE hash = ?").run(now, fee as number, tick.hash);
    }
    if (!payer && tick.received_at === null) {
      db.query("UPDATE tick SET received_at = ? WHERE hash = ?").run(now, tick.hash);
    }
    if (newlyConfirmed && row.stage === "active" && !tick.abandoned) {
      const coversGrace = row.paid_hold_at === null && row.paid_until >= now - PAYMENT_GRACE_MS;
      const startsAt = coversGrace ? row.paid_until : Math.max(row.paid_until, row.paid_hold_at ?? now);
      db.query("UPDATE lesson SET paid_until = ? WHERE id = ?").run(startsAt + TICK_MS, row.id);
    }
  })();
  if (newlyConfirmed) void verifyHub(row, tick).catch(error => {
    console.warn("LessonFare hub confirmation unavailable", tick.hash, String(error));
  });
  announce(findLesson(row.id)!);
}

async function verifyHub(row: LessonRow, tick: TickRow) {
  if (!tick.witness_channel || !tick.witness_balance) return;
  const channel = (await channelsFor(row.tutor_key)).find(item => item.channel_id === tick.witness_channel);
  if (!channel || BigInt(channel.local_balance) !== BigInt(tick.witness_balance) - BigInt(tick.amount)) return;
  db.query("UPDATE tick SET hub_verified_at = ? WHERE hash = ?").run(Date.now(), tick.hash);
}

function canClaim(row: LessonRow, now: number) {
  return row.free_left_ms <= 0 && row.paid_hold_at === null &&
    row.paid_until <= now + PAY_AHEAD_MS && canPay(row, now);
}

async function claim(row: LessonRow, hash: unknown) {
  if (typeof hash !== "string" || claims.has(row.id) || !canClaim(row, Date.now())) return;
  const invoice = currentInvoice(row.id);
  if (!invoice || invoice.hash !== hash || invoice.sent) return;
  claims.add(row.id);
  try {
    const channel = (await channelsFor(row.tutor_key)).find(item => item.state.state_name === "ChannelReady" && item.enabled);
    const latest = findLesson(row.id);
    const now = Date.now();
    if (!channel || !latest || !canClaim(latest, now) || currentInvoice(row.id)?.hash !== hash) return;
    db.query("UPDATE tick SET sent_at = ?, witness_channel = ?, witness_balance = ? WHERE hash = ? AND sent_at IS NULL")
      .run(now, channel.channel_id, channel.local_balance, hash);
    send(latest.student_key, { type: "send", id: latest.id, invoice });
    announce(latest);
  } finally {
    claims.delete(row.id);
  }
}

function submitInvoice(row: LessonRow, msg: Record<string, unknown>) {
  const { hash, address, amount } = msg;
  if (row.stage !== "active" || currentInvoice(row.id) || typeof hash !== "string" || !HASH.test(hash) ||
      typeof address !== "string" || !/^fibt1[a-z0-9]{10,2000}$/.test(address) || amount !== tickAmount(row.rate)) return;
  db.query("INSERT OR IGNORE INTO tick(hash, lesson_id, address, amount) VALUES (?, ?, ?, ?)")
    .run(hash, row.id, address, amount as number);
  announce(row);
}

async function recovery(row: LessonRow, key: string) {
  const observed = await hubRpc<{ channels: { state: unknown }[] }>("list_channels", {
    pubkey: key,
    include_closed: true,
  });
  if (!observed.channels.some(channel => /WAITING_ONCHAIN_SETTLEMENT/i.test(JSON.stringify(channel.state)))) return;
  const invoice = currentInvoice(row.id);
  if (invoice) db.query("UPDATE tick SET abandoned = 1 WHERE hash = ?").run(invoice.hash);
  db.query("UPDATE lesson SET settlement_pending = 1 WHERE id = ?").run(row.id);
  announce(findLesson(row.id)!);
}

export const signalling = {
  maxPayloadLength: 65_536,
  idleTimeout: 40,
  open(ws: Socket) {
    const { key } = ws.data;
    const previous = clients.get(key);
    clients.set(key, ws);
    previous?.close(4000, "Another LessonFare tab is open");
    const row = current(key);
    if (row) announce(row);
  },
  close(ws: Socket) {
    if (clients.get(ws.data.key) !== ws) return;
    clients.delete(ws.data.key);
    const row = current(ws.data.key);
    if (row) {
      hearts.get(row.id)?.delete(ws.data.key);
      announce(row);
    }
  },
  message(ws: Socket, raw: string | Buffer) {
    if (typeof raw !== "string" || clients.get(ws.data.key) !== ws) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
      if (!msg || typeof msg !== "object") return;
    } catch {
      return;
    }
    const key = ws.data.key;
    if (msg.type === "presence") {
      touchAccount(key);
      return;
    }
    const row = typeof msg.id === "string" ? findLesson(msg.id) : null;
    if (!row) return;
    const role = roleFor(row, key);
    if (!role) return;
    const now = Date.now();
    const active = row.stage === "active";
    const recipient = role === "tutor" ? row.student_key : row.tutor_key;
    switch (msg.type) {
      case "resume":
        announce(row);
        break;
      case "accept":
        if (role === "tutor" && row.stage === "waiting") {
          db.query("UPDATE lesson SET stage = 'active', started_at = ? WHERE id = ?").run(now, row.id);
          announce(findLesson(row.id)!);
        }
        break;
      case "end":
        if (row.stage !== "ended") end(row, row.stage === "waiting" ? "Request ended" : "Lesson ended");
        break;
      case "signal":
        if (active && msg.signal && typeof msg.signal === "object") {
          send(recipient, { type: "signal", id: row.id, signal: msg.signal });
        }
        break;
      case "beat": {
        if (!active) break;
        const beats = hearts.get(row.id) ?? new Map<string, Beat>();
        const previous = beats.get(key);
        if (previous && now - previous.at < 150 && previous.rtc === msg.rtc && previous.wallet === msg.wallet) break;
        beats.set(key, { at: now, rtc: msg.rtc === true, wallet: msg.wallet === true });
        hearts.set(row.id, beats);
        const connected = canPay(row, now);
        if ((row.paid_hold_at === null) !== connected) announce(row);
        send(key, { type: "lease", id: row.id, at: now, connected,
          peerOnline: peerOnline(row, key, now) });
        break;
      }
      case "pause":
        if (active && role === "tutor") {
          db.query("UPDATE lesson SET paused = ? WHERE id = ?").run(Number(msg.paused === true), row.id);
          announce(findLesson(row.id)!);
        }
        break;
      case "invoice":
        if (role === "tutor") submitInvoice(row, msg);
        break;
      case "claim": {
        if (role === "student") void claim(row, msg.hash).catch(error => {
          console.warn("LessonFare could not read the tutor balance before payment", String(error));
        });
        break;
      }
      case "not-sent":
        if (role === "student" && typeof msg.hash === "string") {
          db.query("UPDATE tick SET sent_at = NULL WHERE hash = ? AND lesson_id = ? AND paid_at IS NULL AND received_at IS NULL AND abandoned = 0")
            .run(msg.hash, row.id);
          announce(row);
        }
        break;
      case "paid":
        if (role === "student") confirm(row, true, msg);
        break;
      case "received":
        if (role === "tutor") confirm(row, false, msg);
        break;
      case "failed":
        if (role === "student" && typeof msg.hash === "string") {
          db.query("UPDATE tick SET abandoned = 2 WHERE hash = ? AND lesson_id = ? AND paid_at IS NULL AND received_at IS NULL")
            .run(msg.hash, row.id);
          announce(row);
        }
        break;
      case "recovery":
        if (active) void recovery(row, key).catch(() => undefined);
        break;
    }
  },
};

setInterval(() => {
  const now = Date.now();
  const rows = db.query<LessonRow, []>("SELECT * FROM lesson WHERE stage != 'ended'").all();
  for (const row of rows) {
    if (row.stage === "waiting") {
      if (now - row.requested_at >= pendingForMs) end(row, "Request timed out");
      continue;
    }
    const connected = canPay(row, now);
    const free = connected && row.free_left_ms > 0;
    const paused = !free && (Boolean(row.paused) || !connected || row.paid_until + PAYMENT_GRACE_MS <= now);
    const prev = latest.get(row.id);
    const elapsed = prev ? Math.min(now - prev.at, 1_000) : 0;
    if (free && prev?.free) {
      db.query("UPDATE lesson SET free_left_ms = max(0, free_left_ms - ?) WHERE id = ?").run(elapsed, row.id);
    }
    if (paused && prev?.pause) db.query("UPDATE lesson SET paused_ms = paused_ms + ? WHERE id = ?")
      .run(elapsed, row.id);

    const student = hearts.get(row.id)?.get(row.student_key);
    const tutor = hearts.get(row.id)?.get(row.tutor_key);
    const offline = !mayStartTick(now, student?.at ?? 0, tutor?.at ?? 0, Boolean(student?.rtc && tutor?.rtc));
    const outageAt = offline ? prev?.outageAt ?? now : null;
    latest.set(row.id, { at: now, free, pause: paused, outageAt });
    if (outageAt !== null && now - outageAt > endAfterMs) {
      end(row, "Connection lost");
    } else {
      announce(findLesson(row.id)!);
    }
  }
}, 1_000).unref();
