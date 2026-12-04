import { Fiber } from "@nervosnetwork/fiber-js";
import { PasskeyCredentialProvider, scriptToAddress } from "@fiber-pay/sdk/browser";
import { parseDocument } from "yaml";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { authMessage, HUB_KEY } from "../src/protocol.ts";

export const HUB = "/dns4/fiber-hub.geiser.cloud/tcp/443/wss/p2p/QmUJ2vBhXKcwUKX2utNZBi9HYVPgFrhr8vxLNqp7UjuBtS";

type Script = Parameters<typeof scriptToAddress>[0];
export type BrowserWallet = Awaited<ReturnType<typeof openWallet>>;

export async function openWallet(profile = "lessonfare", hub = HUB) {
  if (!crossOriginIsolated) throw new Error("This browser cannot open the payment account.");
  const credential = new PasskeyCredentialProvider(profile);
  if (credential.isConfigured()) await credential.unlock();
  else await credential.register("LessonFare");

  const fiber = new Fiber();
  const config = parseDocument(
    fiber.getDefaultConfig("testnet", "https://testnet.ckbapp.dev/"),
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

  return {
    rpc,
    connect,
    async hubConnected() {
      const { peers } = await rpc<{ peers: { pubkey: string }[] }>("list_peers");
      return peers.some(peer => peer.pubkey === HUB_KEY);
    },
    pubkey: info.pubkey,
    address: scriptToAddress(info.default_funding_lock_script, "testnet"),
    lockScript: info.default_funding_lock_script,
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
