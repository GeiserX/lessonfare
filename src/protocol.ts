export const BASE = 100_000_000;
export const TICK_SECONDS = 5;
export const FEE_RATE = 25;
export const DEMO_AMOUNT = 10 * BASE;
export const CKB_RPC = "https://testnet.ckbapp.dev/";
export const CKB_RPC_FALLBACK = "https://testnet.ckb.dev/";
export const HUB_KEY = "02af25104b8074615556d81f48be55f3f19a9073f69477c492c378cd012744cfa5";

export type HopHint = {
  pubkey: string;
  channel_outpoint: string;
  fee_rate: string;
  tlc_expiry_delta: string;
};

export type Role = "tutor" | "student";

export type Tutor = {
  handle: string;
  name: string;
  bio: string;
  languages: string;
  photo: string | null;
  rate: number;
  freeMinutes: number;
  available: boolean;
};

export type Lesson = {
  id: string;
  tutor: string;
  student: string;
  rate: number;
  freeSeconds: number;
  freeLeftMs: number;
  stage: "waiting" | "active" | "ended";
  reason: string | null;
  paused: boolean;
  pausedMs: number;
  startedAt: number | null;
  endedAt: number | null;
  paidUntil: number;
  paidTicks: number;
  hubConfirmedTicks: number;
  pendingTicks: number;
  paid: number;
  fee: number;
  settlementPending: boolean;
};

export type Invoice = {
  hash: string;
  address: string;
  amount: number;
  sent: boolean;
  sentAt: number | null;
};

export type Session = { tutor: Tutor | null; wallet: string; creditAvailable: boolean };

export function hex(amount: number) {
  return "0x" + amount.toString(16);
}

export function tickAmount(rate: number) {
  return Math.round(rate * TICK_SECONDS / 60);
}

export function feeLimit(amount: number) {
  return hex(Math.ceil(amount * FEE_RATE / 1000));
}

export function authMessage(nonce: string, fiberKey: string, fundingKey: string) {
  return new TextEncoder().encode("LessonFare wallet v1\n" + nonce + "\n" + fiberKey + "\n" + fundingKey);
}
