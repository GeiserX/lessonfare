import { ccc } from "@ckb-ccc/core";
import { CKB_RPC, CKB_RPC_FALLBACK, hex, DEMO_AMOUNT, HUB_KEY, type HopHint } from "./protocol.ts";

const RPC = "http://127.0.0.1:8227";
const SHA = /^0x[a-f0-9]{64}$/;
export const PUBKEY = /^(02|03)[a-f0-9]{64}$/;
export const HASH = SHA;
// The wallet needs a live 61 CKB change cell after its 100 CKB contribution.
const MIN_WALLET_CAPACITY = 162n * 100_000_000n;
const GRANT = 170n * 100_000_000n;
const HUB_FUNDING = "0xba43b7400";

export type Channel = {
  channel_id: string;
  pubkey: string;
  created_at: string;
  enabled: boolean;
  pending_tlcs: unknown[];
  funding_udt_type_script?: unknown;
  local_balance: string;
  remote_balance: string;
  state: { state_name: string; state_flags?: string };
  local_shutdown_script?: unknown;
  shutdown_transaction_hash?: string;
  channel_outpoint?: string;
  failure_detail?: string | null;
  tlc_fee_proportional_millionths: string;
  tlc_expiry_delta: string;
};

export type Funding = Awaited<ReturnType<typeof prepareFunding>>;

const chain = new ccc.ClientPublicTestnet({ url: CKB_RPC, fallbacks: [CKB_RPC_FALLBACK] });
const treasuryFile = process.env.LESSONFARE_TREASURY_FILE;
const treasuryKey = treasuryFile ? "0x" + (await Bun.file(treasuryFile).text()).trim() : undefined;
const treasury = treasuryKey ? new ccc.SignerCkbPrivateKey(chain, treasuryKey) : null;

export function fundingLock(pubkey: string) {
  const lock = ccc.Script.from({
    codeHash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
    hashType: "type",
    args: ccc.hashCkb("0x" + pubkey).slice(0, 42),
  });
  return lock;
}

export function addressFor(pubkey: string) {
  return ccc.Address.fromScript(fundingLock(pubkey), chain).toString();
}

export async function hubRpc<T>(method: string, params?: object): Promise<T> {
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ? [params] : [] }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error("Payment service returned HTTP " + response.status);
  const body = await response.json() as { result: T; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

export async function channelsFor(pubkey: string) {
  const reply = await hubRpc<{ channels: Channel[] }>("list_channels", {
    pubkey,
    include_closed: true,
  });
  return reply.channels;
}

export async function fundingChannelsFor(pubkey: string) {
  const [channels, pending] = await Promise.all([
    channelsFor(pubkey),
    hubRpc<{ channels: Channel[] }>("list_channels", { pubkey, only_pending: true }),
  ]);
  return [...new Map([...pending.channels, ...channels].map(channel => [channel.channel_id, channel])).values()];
}

export async function refreshPeer(pubkey: string) {
  const channels = await channelsFor(pubkey);
  if (channels.some(channel => channel.pending_tlcs.length)) return false;
  try {
    await hubRpc("disconnect_peer", { pubkey });
  } catch (error) {
    if (!/not (connected|found)|does not exist/i.test(String(error))) throw error;
  }
  return true;
}

export async function routeTo(pubkey: string): Promise<HopHint | null> {
  const [channels, { peers }] = await Promise.all([
    channelsFor(pubkey),
    hubRpc<{ peers: { pubkey: string }[] }>("list_peers"),
  ]);
  const peerReady = peers.some(peer => peer.pubkey === pubkey);
  const channel = channels.find(row => row.state.state_name === "ChannelReady" && row.enabled && row.channel_outpoint);
  if (!peerReady || !channel?.channel_outpoint) {
    console.info("LessonFare tutor route unavailable", {
      peer: pubkey.slice(0, 12), connected: peerReady,
      channels: channels.map(row => ({ state: row.state.state_name, enabled: row.enabled })),
    });
    return null;
  }
  return {
    pubkey: HUB_KEY,
    channel_outpoint: channel.channel_outpoint,
    fee_rate: channel.tlc_fee_proportional_millionths,
    tlc_expiry_delta: channel.tlc_expiry_delta,
  };
}

export function prepareFunding(pubkey: string) {
  return { pubkey, address: addressFor(pubkey), lock: fundingLock(pubkey) };
}

export function creditEnabled() {
  return treasury !== null;
}

async function spendableCapacity(lock: ccc.Script, limit?: bigint) {
  let balance = 0n;
  for await (const input of chain.findCellsOnChain({
    script: lock,
    scriptType: "lock",
    scriptSearchMode: "exact",
    filter: { outputDataLenRange: [0, 1] },
  })) {
    balance += input.cellOutput.capacity;
    if (limit !== undefined && balance >= limit) break;
  }
  return balance;
}

export async function walletContribution(funding: Funding) {
  const withCredit = MIN_WALLET_CAPACITY + BigInt(DEMO_AMOUNT);
  const balance = await spendableCapacity(funding.lock, withCredit);
  if (balance >= withCredit) return "0x28fa6ae00";
  return balance >= MIN_WALLET_CAPACITY ? "0x2540be400" : null;
}

export async function fundingBalances() {
  const script = await hubFundingScript();
  const hubLock = ccc.Script.from({ codeHash: script.code_hash, hashType: script.hash_type, args: script.args });
  const treasuryAddress = await treasury?.getRecommendedAddressObj();
  const [hub, sponsor] = await Promise.all([
    spendableCapacity(hubLock),
    treasuryAddress ? spendableCapacity(treasuryAddress.script) : null,
  ]);
  return [
    { wallet: "hub", address: ccc.Address.fromScript(hubLock, chain).toString(), balance: hub },
    ...(treasuryAddress && sponsor !== null
      ? [{ wallet: "treasury", address: treasuryAddress.toString(), balance: sponsor }]
      : []),
  ];
}

export async function hubFundingScript() {
  const { default_funding_lock_script } = await hubRpc<{
    default_funding_lock_script: { code_hash: string; hash_type: ccc.HashType; args: string };
  }>("node_info");
  return default_funding_lock_script;
}

export async function grant(funding: Funding, saveBeforeBroadcast: (hash: string, tx: string) => void) {
  if (!treasury) throw new Error("Demo credit is unavailable.");
  const tx = ccc.Transaction.from({
    outputs: [{ lock: funding.lock, capacity: GRANT }],
    outputsData: ["0x"],
  });
  await tx.completeInputsByCapacity(treasury);
  await tx.completeFeeBy(treasury, 1000n);
  const signed = await treasury.signTransaction(tx);
  const hash = signed.hash();
  saveBeforeBroadcast(hash, JSON.stringify(signed, (_, value) =>
    typeof value === "bigint" ? ("0x" + value.toString(16)) : value));
  await chain.sendTransaction(signed);
  return hash;
}

export async function rebroadcast(serialized: string) {
  await chain.sendTransaction(ccc.Transaction.from(JSON.parse(serialized)));
}

export async function grantStatus(hash: string) {
  const tx = await chain.getTransaction(hash);
  return tx?.status;
}

export function openChannel(pubkey: string) {
  return hubRpc<{ temporary_channel_id: string }>("open_channel", {
    pubkey,
    funding_amount: HUB_FUNDING,
    public: process.env.LESSONFARE_PRIVATE_CHANNELS !== "1",
    tlc_fee_proportional_millionths: "0x4e20",
  });
}

export function sendCredit(pubkey: string) {
  return hubRpc<{ payment_hash: string }>("send_payment", {
    target_pubkey: pubkey,
    amount: hex(DEMO_AMOUNT),
    keysend: true,
    max_fee_rate: "0x19",
    max_fee_amount: "0x3e8",
    timeout: "0x4",
  });
}
