import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import type { Invoice, Lesson, Role, Tutor } from "./protocol.ts";

const directory = process.env.LESSONFARE_DATA ?? "data";
mkdirSync(directory, { recursive: true, mode: 0o700 });
export const db = new Database(directory + "/lessonfare.sqlite", { create: true, strict: true });
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS account (
    pubkey TEXT PRIMARY KEY,
    funding_key TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    expires_at INTEGER NOT NULL,
    address TEXT NOT NULL,
    last_seen INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS tutor (
    pubkey TEXT PRIMARY KEY REFERENCES account(pubkey),
    handle TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    bio TEXT NOT NULL,
    languages TEXT NOT NULL,
    photo TEXT,
    rate INTEGER NOT NULL,
    free_minutes INTEGER NOT NULL,
    available INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS lesson (
    id TEXT PRIMARY KEY,
    tutor_key TEXT NOT NULL REFERENCES tutor(pubkey),
    student_key TEXT NOT NULL REFERENCES account(pubkey),
    tutor_name TEXT NOT NULL,
    student_name TEXT NOT NULL,
    rate INTEGER NOT NULL,
    free_seconds INTEGER NOT NULL,
    free_left_ms INTEGER NOT NULL,
    stage TEXT NOT NULL,
    reason TEXT,
    paused INTEGER NOT NULL DEFAULT 0,
    paused_ms INTEGER NOT NULL DEFAULT 0,
    settlement_pending INTEGER NOT NULL DEFAULT 0,
    requested_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER,
    paid_until INTEGER NOT NULL DEFAULT 0,
    paid_hold_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS lesson_participants ON lesson(tutor_key, student_key, stage);
  CREATE TABLE IF NOT EXISTS tick (
    hash TEXT PRIMARY KEY,
    lesson_id TEXT NOT NULL REFERENCES lesson(id),
    address TEXT NOT NULL,
    amount INTEGER NOT NULL,
    fee INTEGER NOT NULL DEFAULT 0,
    sent_at INTEGER,
    paid_at INTEGER,
    received_at INTEGER,
    witness_channel TEXT,
    witness_balance TEXT,
    hub_verified_at INTEGER,
    abandoned INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS tick_lesson ON tick(lesson_id);
  CREATE TABLE IF NOT EXISTS sponsor (
    id TEXT PRIMARY KEY,
    pubkey TEXT NOT NULL REFERENCES account(pubkey),
    ip_hash TEXT NOT NULL,
    kind TEXT NOT NULL,
    funded_at INTEGER NOT NULL,
    tx_hash TEXT,
    signed_tx TEXT,
    status TEXT NOT NULL DEFAULT 'reserved'
  );
  CREATE INDEX IF NOT EXISTS sponsor_day ON sponsor(funded_at, pubkey, ip_hash);
`);

const tutorColumns = db.query<{ name: string }, []>("PRAGMA table_info(tutor)").all();
if (!tutorColumns.some(column => column.name === "photo")) db.exec("ALTER TABLE tutor ADD COLUMN photo TEXT");
const accountColumns = db.query<{ name: string }, []>("PRAGMA table_info(account)").all();
if (!accountColumns.some(column => column.name === "last_seen")) {
  db.exec("ALTER TABLE account ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0");
  db.query("UPDATE account SET last_seen = expires_at - ?").run(30 * 86_400_000);
}
const lessonColumns = db.query<{ name: string }, []>("PRAGMA table_info(lesson)").all();
if (!lessonColumns.some(column => column.name === "paid_hold_at")) {
  db.exec("ALTER TABLE lesson ADD COLUMN paid_hold_at INTEGER");
}
const tickColumns = db.query<{ name: string }, []>("PRAGMA table_info(tick)").all();
for (const [name, type] of [["witness_channel", "TEXT"], ["witness_balance", "TEXT"], ["hub_verified_at", "INTEGER"]]) {
  if (!tickColumns.some(column => column.name === name)) db.exec(`ALTER TABLE tick ADD COLUMN ${name} ${type}`);
}

export type Account = {
  pubkey: string;
  funding_key: string;
  address: string;
};

export function touchAccount(pubkey: string) {
  const now = Date.now();
  db.query("UPDATE account SET last_seen = ? WHERE pubkey = ? AND last_seen < ?")
    .run(now, pubkey, now - 30_000);
}

export type LessonRow = {
  id: string;
  tutor_key: string;
  student_key: string;
  tutor_name: string;
  student_name: string;
  rate: number;
  free_seconds: number;
  free_left_ms: number;
  stage: Lesson["stage"];
  reason: string | null;
  paused: number;
  paused_ms: number;
  settlement_pending: number;
  requested_at: number;
  started_at: number | null;
  ended_at: number | null;
  paid_until: number;
  paid_hold_at: number | null;
};

export type TickRow = {
  hash: string;
  address: string;
  amount: number;
  fee: number;
  sent_at: number | null;
  paid_at: number | null;
  received_at: number | null;
  witness_channel: string | null;
  witness_balance: string | null;
  hub_verified_at: number | null;
  abandoned: number;
};

export function findTutor(key: string, byHandle = false) {
  const row = db.query<Omit<Tutor, "available"> & { pubkey: string; available: number }, [string]>(`
    SELECT pubkey, handle, name, bio, languages, photo, rate, free_minutes AS freeMinutes, available
    FROM tutor WHERE ${byHandle ? "handle" : "pubkey"} = ?
  `).get(key);
  if (!row) return null;
  const { pubkey, available, ...card } = row;
  return { pubkey, card: { ...card, available: Boolean(available) } };
}

export function findLesson(id: string) {
  return db.query<LessonRow, [string]>("SELECT * FROM lesson WHERE id = ?").get(id);
}

export function roleFor(lesson: LessonRow, pubkey: string): Role | null {
  if (pubkey === lesson.tutor_key) return "tutor";
  if (pubkey === lesson.student_key) return "student";
  return null;
}

export function ticksFor(id: string) {
  return db.query<TickRow, [string]>(`
    SELECT hash, address, amount, fee, sent_at, paid_at, received_at, abandoned,
      witness_channel, witness_balance, hub_verified_at
    FROM tick WHERE lesson_id = ? ORDER BY rowid
  `).all(id);
}

export function currentInvoice(id: string): Invoice | null {
  const row = db.query<TickRow, [string]>(`
    SELECT hash, address, amount, sent_at FROM tick
    WHERE lesson_id = ? AND abandoned = 0 AND (paid_at IS NULL OR received_at IS NULL)
    ORDER BY rowid LIMIT 1
  `).get(id);
  return row ? { hash: row.hash, address: row.address, amount: row.amount, sent: row.sent_at !== null, sentAt: row.sent_at } : null;
}

export function lessonView(lesson: LessonRow, now = Date.now()): Lesson {
  const ticks = ticksFor(lesson.id);
  const confirmed = ticks.filter(tick => tick.paid_at !== null && tick.received_at !== null);
  return {
    id: lesson.id,
    tutor: lesson.tutor_name,
    student: lesson.student_name,
    rate: lesson.rate,
    freeSeconds: lesson.free_seconds,
    freeLeftMs: lesson.free_left_ms,
    stage: lesson.stage,
    reason: lesson.reason,
    paused: Boolean(lesson.paused),
    pausedMs: lesson.paused_ms,
    startedAt: lesson.started_at,
    endedAt: lesson.ended_at,
    paidUntil: lesson.paid_hold_at !== null && lesson.paid_until > lesson.paid_hold_at
      ? now + lesson.paid_until - lesson.paid_hold_at
      : lesson.paid_until,
    paidTicks: confirmed.length,
    hubConfirmedTicks: confirmed.filter(tick => tick.hub_verified_at !== null).length,
    pendingTicks: ticks.filter(tick => tick.sent_at !== null && tick.abandoned !== 2 &&
      (tick.paid_at === null || tick.received_at === null)).length,
    paid: confirmed.reduce((total, tick) => total + tick.amount, 0),
    fee: confirmed.reduce((total, tick) => total + tick.fee, 0),
    settlementPending: Boolean(lesson.settlement_pending),
  };
}
