import { Fiber } from "@nervosnetwork/fiber-js";
import { PasskeyCredentialProvider, scriptToAddress } from "@fiber-pay/sdk/browser";
import { parseDocument } from "yaml";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { authMessage, CKB_RPC, CKB_RPC_FALLBACK, HUB_KEY } from "../src/protocol.ts";

export const HUB = "/dns4/fiber-hub.geiser.cloud/tcp/443/wss/p2p/QmUJ2vBhXKcwUKX2utNZBi9HYVPgFrhr8vxLNqp7UjuBtS";

type Script = Parameters<typeof scriptToAddress>[0];
export type BrowserWallet = Awaited<ReturnType<typeof openWallet>>;

async function selectRpc() {
  try {
    const response = await fetch(CKB_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(2_400),
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_tip_block_number", params: [] }),
    });
    if (response.ok && /^0x[0-9a-f]+$/.test((await response.json()).result)) return CKB_RPC;
  } catch {
    return CKB_RPC_FALLBACK;
  }
  return CKB_RPC_FALLBACK;
}

export async function openWallet(profile = "lessonfare", hub = HUB) {
  if (!crossOriginIsolated) throw new Error("This browser cannot open the payment account.");
  const credential = new PasskeyCredentialProvider(profile);
  if (credential.isConfigured()) await credential.unlock();
  else await credential.register("LessonFare");

  const fiber = new Fiber();
  const config = parseDocument(
    fiber.getDefaultConfig("testnet", await selectRpc()),
    { schema: "failsafe" },
  );
  config.setIn(["fiber", "listening_addr"], "/ip4/127.0.0.1/tcp/8228");
  config.setIn(["fiber", "bootnode_addrs"], []);
  config.setIn(["fiber", "announce_listening_addr"], "false");
  config.setIn(["fiber", "auto_accept_channel_ckb_funding_amount"], "0");
  config.setIn(["ckb", "udt_whitelist", 0, "auto_accept_amount"], "0");
  const fiberSecret = await credential.getFiberKeyPair();
  const fundingSecret = await credential.getCkbSecretKey();
  if (!fundingSecret) throw new Error("The passkey does not have a funding account.");
  const toHex = (value: Uint8Array) => value.toHex();
  const fundingKey = toHex(secp256k1.getPublicKey(fundingSecret));
  function rpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    return fiber.invokeCommand(method, params === undefined ? [] : [params]) as Promise<T>;
  }

  let info: { pubkey: string; default_funding_lock_script: Script };
  try {
    await fiber.start(config.toString({ lineWidth: 0 }), fiberSecret, fundingSecret, undefined, "error", "/" + profile);
    info = await rpc("node_info");
  } catch (error) {
    await fiber.stop().catch(() => undefined);
    throw error;
  }
  const connect = () => rpc("connect_peer", { address: hub, save: true });
  let ckbWallet: ReturnType<typeof loadCkbWallet> | undefined;
  async function loadCkbWallet() {
    const { ccc } = await import("@ckb-ccc/core");
    const client = new ccc.ClientPublicTestnet({
      url: CKB_RPC,
      fallbacks: [CKB_RPC_FALLBACK],
    });
    const signer = new ccc.SignerCkbPrivateKey(client, "0x" + toHex(fundingSecret!));
    return { ccc, client, signer };
  }

  return {
    rpc,
    connect,
    async reconnect() {
      await rpc("disconnect_peer", { pubkey: HUB_KEY }).catch(() => undefined);
      await connect();
    },
    async hubConnected() {
      const { peers } = await rpc<{ peers: { pubkey: string }[] }>("list_peers");
      return peers.some(peer => peer.pubkey === HUB_KEY);
    },
    pubkey: info.pubkey,
    address: scriptToAddress(info.default_funding_lock_script, "testnet"),
    lockScript: info.default_funding_lock_script,
    async settledBalance() {
      const { signer } = await (ckbWallet ??= loadCkbWallet());
      return Number(await signer.getBalance());
    },
    async sendOnChain(destination: string, amount: string | null) {
      const { ccc, client, signer } = await (ckbWallet ??= loadCkbWallet());
      if (!/^ckt1[a-z0-9]+$/.test(destination)) throw new Error("Enter a CKB testnet address.");
      const address = await ccc.Address.fromString(destination, client).catch(() => {
        throw new Error("Enter a valid CKB testnet address.");
      });
      if (amount !== null && (!/^\d+(?:\.\d{1,8})?$/.test(amount) || amount.length > 20)) {
        throw new Error("Enter an amount with up to eight decimal places.");
      }
      const output = ccc.CellOutput.from({ lock: address.script });
      const minimumCapacity = BigInt(output.occupiedSize) * 100_000_000n;
      output.capacity = amount === null ? minimumCapacity : ccc.fixedPointFrom(amount);
      if (output.capacity < minimumCapacity) {
        throw new Error("This address needs at least " + output.occupiedSize + " CKB in the transfer.");
      }
      const tx = ccc.Transaction.from({ outputs: [output], outputsData: ["0x"] });
      try {
        if (amount === null) {
          await tx.completeInputsAll(signer);
          await tx.completeFeeChangeToOutput(signer, 0, 1_000n, undefined, { shouldAddInputs: false });
        } else {
          await tx.completeInputsByCapacity(signer);
          await tx.completeFeeBy(signer, 1_000n);
        }
        return await signer.sendTransaction(tx);
      } catch (error) {
        if (/insufficient|capacity|not enough/i.test(String(error))) {
          throw new Error("Leave enough settled CKB to cover this transfer and its network fee.");
        }
        throw new Error("The test network did not confirm the transfer request. Check your balance before retrying.");
      }
    },
    prove(nonce: string) {
      const message = authMessage(nonce, info.pubkey, fundingKey);
      return {
        nonce,
        pubkey: info.pubkey,
        fundingKey,
        proof: toHex(secp256k1.sign(message, fiberSecret)),
        fundingProof: toHex(secp256k1.sign(message, fundingSecret)),
      };
    },
  };
}
