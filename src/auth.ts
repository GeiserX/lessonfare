import { createHash, randomBytes } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { addressFor, PUBKEY } from "./hub.ts";
import { authMessage } from "./protocol.ts";
import { type Account, db, touchAccount } from "./store.ts";

const challenges = new Map<string, { at: number; ip: string }>();
const sessionLife = 30 * 24 * 60 * 60 * 1_000;
const proofPattern = /^[a-f0-9]{128}$/;
const noncePattern = /^[a-f0-9]{64}$/;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const secret = () => randomBytes(32).toString("hex");

export function challenge(ip: string) {
  const now = Date.now();
  for (const [nonce, value] of challenges) {
    if (now - value.at > 120_000) challenges.delete(nonce);
  }
  if (challenges.size >= 2_000 ||
      Array.from(challenges.values()).filter(record => record.ip === ip).length >= 20) return null;
  const nonce = secret();
  challenges.set(nonce, { at: now, ip });
  return nonce;
}

export function authenticate(body: Record<string, unknown>, ip: string) {
  const { nonce, pubkey, fundingKey, proof, fundingProof } = body;
  if (typeof nonce !== "string" || !noncePattern.test(nonce) ||
      typeof pubkey !== "string" || !PUBKEY.test(pubkey) ||
      typeof fundingKey !== "string" || !PUBKEY.test(fundingKey) ||
      typeof proof !== "string" || !proofPattern.test(proof) ||
      typeof fundingProof !== "string" || !proofPattern.test(fundingProof)) return null;
  const challenge = challenges.get(nonce);
  challenges.delete(nonce);
  if (!challenge || challenge.ip !== ip || Date.now() - challenge.at > 120_000) return null;

  const message = authMessage(nonce, pubkey, fundingKey);
  if (!secp256k1.verify(Uint8Array.fromHex(proof), message, Uint8Array.fromHex(pubkey)) ||
      !secp256k1.verify(Uint8Array.fromHex(fundingProof), message, Uint8Array.fromHex(fundingKey))) return null;

  const token = secret();
  const account = { pubkey, funding_key: fundingKey, address: addressFor(fundingKey) };
  const result = db.query(`
    INSERT INTO account(pubkey, funding_key, token_hash, expires_at, address) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(pubkey) DO UPDATE SET token_hash = excluded.token_hash, expires_at = excluded.expires_at
    WHERE account.funding_key = excluded.funding_key
  `).run(pubkey, fundingKey, hash(token), Date.now() + sessionLife, account.address);
  if (!result.changes) return null;
  touchAccount(pubkey);
  return { account, token, maxAge: sessionLife / 1000 };
}

export function accountFor(request: Request) {
  const token = request.headers.get("cookie")?.match(/(?:^|;\s*)lf_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  if (!token) return null;
  const account = db.query<Account, [string, number]>(`
    SELECT pubkey, funding_key, address FROM account WHERE token_hash = ? AND expires_at > ?
  `).get(hash(token), Date.now());
  if (account) touchAccount(account.pubkey);
  return account;
}
