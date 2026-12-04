import { expect, test } from "bun:test";
import { ensureChannel, type Wallet } from "../web/client.ts";

test("account setup reconnects on a stalled Fiber handshake", async () => {
  const actions: string[] = [];
  const channel = { channel_id: "test-channel", local_balance: "0x0", state: { state_name: "ChannelReady" } };
  const wallet = {
    async connect() { actions.push("connect"); },
    async reconnect() { actions.push("reconnect"); },
    async rpc() { return { channels: [channel] }; },
  } as unknown as Wallet;
  const fetch = globalThis.fetch;
  const phases = ["connecting", "reconnect", "ready"];
  globalThis.fetch = Object.assign(async () => Response.json({ phase: phases.shift(), closed: false }), {
    preconnect: fetch.preconnect,
  });
  try {
    expect((await ensureChannel(wallet, () => {})).ready).toEqual(channel);
    expect(actions).toEqual(["connect", "connect", "reconnect"]);
  } finally {
    globalThis.fetch = fetch;
  }
}, 10_000);
