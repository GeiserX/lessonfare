import { BASE, DEMO_AMOUNT, type Session } from "../src/protocol.ts";
import type { BrowserWallet } from "./fiber.ts";

export type Wallet = BrowserWallet;
export type Channel = {
  channel_id: string;
  local_balance: string;
  state: { state_name: string; state_flags?: string };
  shutdown_transaction_hash?: string;
};

export const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
export const amountText = (units: number) => (units / BASE).toLocaleString("en", {
  maximumFractionDigits: units < BASE ? 4 : 2,
}) + " CKB";

export function rateText(units: number, interval: "min" | "hour") {
  return amountText(units) + "/" + interval;
}

export function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
}

export function html(value: string | number) {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value).replace(/[&<>"']/g, character => entities[character]);
}

export class ApiError extends Error {
  constructor(message: string, readonly code?: string, readonly status?: number) { super(message); }
}

export async function api<T>(path: string, data?: object): Promise<T> {
  const response = await fetch("/api/" + path, data ? {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(18_000),
  } : { signal: AbortSignal.timeout(18_000) });
  const json = await response.json();
  if (!response.ok) throw new ApiError(json.error ?? "Try again in a moment.", json.code, response.status);
  return json;
}

let walletStart: Promise<Wallet> | undefined;

export async function unlock(progress: (text: string) => void) {
  progress("Opening your payment account…");
  const { openWallet } = await import("./fiber.ts");
  walletStart ??= openWallet().catch(error => {
    walletStart = undefined;
    throw error;
  });
  const wallet = await walletStart;
  progress("Verifying your passkey…");
  const { nonce } = await api<{ nonce: string }>("challenge", {});
  const session = await api<Session>("session", wallet.prove(nonce));
  if (wallet.address !== session.wallet) throw new Error("Your payment account could not be verified.");
  return { session, wallet };
}

export async function waitForHub(wallet: Wallet, timeout = 18_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await wallet.hubConnected()) return;
    await wallet.connect().catch(() => undefined);
    await pause(800);
  }
  throw new Error("Your payment account could not reconnect. Try again in a moment.");
}

export async function channel(wallet: Wallet) {
  const { channels } = await wallet.rpc<{ channels: Channel[] }>("list_channels", { include_closed: true });
  return channels.find(row => row.state.state_name === "ChannelReady") ?? null;
}

export async function ensureChannel(wallet: Wallet, progress: (text: string, step: number) => void, signal?: AbortSignal) {
  const accepted = new Set<string>();
  progress("Connecting your payment account…", 1);
  await wallet.connect();
  const until = Date.now() + 185_000;
  let closed = false;
  let connectingSince: number | undefined;
  while (Date.now() < until) {
    signal?.throwIfAborted();
    const result = await api<{ phase: string; temporaryId?: string; contribution?: string; closed: boolean }>(
      "channel", {},
    ).catch(error => {
      if (error instanceof ApiError && error.status === 503) return null;
      if (error instanceof TypeError || error instanceof DOMException && error.name === "TimeoutError") return null;
      throw error;
    });
    if (!result) {
      await pause(2_500);
      continue;
    }
    closed ||= result.closed;
    if (result.phase === "ready") {
      const ready = await channel(wallet);
      if (ready) {
        progress("Your payment account is ready.", 3);
        return { ready, closed };
      }
    }
    const connecting = result.phase === "connecting" || result.phase === "reconnect";
    progress(closed ? "Restoring your payment account…" : result.phase === "funding"
      ? "Confirming test funds. Allow about a minute for this step."
      : connecting ? "Connecting your payment account…"
        : "Opening your payment account on the CKB test network. Allow about a minute.",
    result.phase === "funding" || connecting ? 1 : 2);
    if (connecting) {
      const now = Date.now();
      connectingSince ??= now;
      if (result.phase === "reconnect" || now - connectingSince >= 7_000) {
        await wallet.reconnect().catch(() => undefined);
        connectingSince = Date.now();
      } else {
        await wallet.connect().catch(() => undefined);
      }
    } else {
      connectingSince = undefined;
    }
    if (result.phase === "accept" && result.temporaryId && !accepted.has(result.temporaryId)) {
      await wallet.rpc("accept_channel", {
        temporary_channel_id: result.temporaryId,
        funding_amount: result.contribution ?? "0x2540be400",
      }).then(() => accepted.add(result.temporaryId!), () => undefined);
    }
    await pause(2_500);
  }
  throw new Error("Your payment account is still opening. Try again in a moment.");
}

export async function addCredit(topUp = false, signal?: AbortSignal) {
  for (let attempt = 0; attempt < 12; attempt++) {
    signal?.throwIfAborted();
    const result = await api<{ phase: string }>("credit", { topUp });
    if (result.phase === "complete") return;
    if (result.phase === "failed") break;
    await pause(700);
  }
  throw new Error("Your " + amountText(DEMO_AMOUNT) + " of demo credit is still pending. Try again shortly.");
}

export class Signal {
  private socket?: WebSocket;
  private closed = false;
  private restart?: number;
  private delay = 300;
  private heardAt = 0;
  private readonly presence = window.setInterval(() => this.send({ type: "presence" }), 15_000);

  constructor(
    private readonly event: (message: Record<string, unknown>) => void,
    private readonly status: (connected: boolean) => void,
  ) { this.open(); }

  get connected() { return this.socket?.readyState === WebSocket.OPEN; }

  send(message: object) {
    if (this.connected) this.socket?.send(JSON.stringify(message));
  }

  reconnectIfStale(timeout: number) {
    if (!this.connected || performance.now() - this.heardAt < timeout) return;
    const old = this.socket;
    this.socket = undefined;
    this.status(false);
    old?.close();
    this.open();
  }

  private open() {
    const url = new URL("/signal", location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = this.socket = new WebSocket(url);
    ws.onopen = () => {
      this.delay = 300;
      this.heardAt = performance.now();
      this.status(true);
    };
    ws.onmessage = event => {
      if (this.socket !== ws) return;
      this.heardAt = performance.now();
      try {
        this.event(JSON.parse(event.data));
      } catch (error) {
        console.error(error);
      }
    };
    ws.onclose = event => {
      if (this.socket !== ws) return;
      this.status(false);
      if (this.closed || event.code === 4000) return;
      this.restart = window.setTimeout(() => this.open(), this.delay);
      this.delay = Math.min(this.delay * 2, 5_000);
    };
  }

  close() {
    this.closed = true;
    window.clearTimeout(this.restart);
    window.clearInterval(this.presence);
    this.socket?.close();
  }
}
