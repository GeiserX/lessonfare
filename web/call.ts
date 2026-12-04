import { HEARTBEAT_MS, PAY_AHEAD_MS, PAYMENT_GRACE_MS, STALE_AFTER_MS, TICK_MS } from "../src/heartbeat.ts";
import { feeLimit, type HopHint, type Invoice, type Lesson, type Role, hex, tickAmount } from "../src/protocol.ts";
import { addCredit, amountText, api, channel, duration, ensureChannel, html, pause, rateText, type Signal, type Wallet } from "./client.ts";

type Snapshot = { lesson: Lesson; peer: string; invoice: Invoice | null; connected: boolean; peerOnline: boolean; at: number };
type Wire = { description?: RTCSessionDescriptionInit; ice?: RTCIceCandidateInit };

export class Call {
  private readonly connection = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  private data?: RTCDataChannel;
  private heartbeat = Number.NEGATIVE_INFINITY;
  private lease = Number.NEGATIVE_INFINITY;
  private remoteOnline = false;
  private peerSeen = false;
  private freeReconnectUntil = 0;
  private settleAfter = 0;
  private loop: number;
  private paymentLoop: number;
  private rtcQueue = Promise.resolve();
  private pendingIce: RTCIceCandidateInit[] = [];
  private connecting = false;
  private nextOffer = 0;
  private startRequested = false;
  private recoveryRequested = false;
  private ready = false;
  private walletBeat = Number.NEGATIVE_INFINITY;
  private checkingTransport = false;
  private nextWalletCheck = 0;
  private checkingWallet = false;
  private reopenWallet = false;
  private nextAction = 0;
  private working = false;
  private sending = false;
  private ending = false;
  private began = false;
  private routeProbed = false;
  private hopHint: HopHint | null = null;
  private invoiceExpiryDelta?: string;
  private balance = 0;
  private paidIdentities = new Map<string, number>();
  private readonly lifetime = new AbortController();
  private clockOffset: number;
  private status = "";
  private seenPaid = 0;
  private timerStarted = Date.now();

  constructor(
    private readonly container: HTMLElement,
    private readonly wallet: Wallet,
    private readonly socket: Signal,
    private readonly media: MediaStream,
    private readonly role: Role,
    private snapshot: Snapshot,
    private readonly finished: (id: string) => void,
  ) {
    this.clockOffset = snapshot.at - Date.now();
    const other = role === "tutor" ? snapshot.lesson.student : snapshot.lesson.tutor;
    container.innerHTML = `
      <section class="call stack">
        <h1>Lesson with ${html(other)}</h1>
        <div class="videos">
          <figure><video id="remote-video" autoplay playsinline aria-label="${html(other)}"></video><figcaption>${html(other)}</figcaption></figure>
          <figure><video id="local-video" autoplay playsinline muted aria-label="Your camera"></video><figcaption>You</figcaption></figure>
        </div>
        <section class="meter stack" aria-label="Lesson meter">
          <div class="meter-state">
            <span class="dot" id="payment-pulse" aria-hidden="true"></span>
            <p id="call-status" role="status" aria-live="polite">Connecting your lesson…</p>
            <span id="free-clock"></span>
          </div>
          <dl><div><dt>Rate</dt><dd>${html(rateText(snapshot.lesson.rate, "min"))}</dd></div>
            <div><dt>Time paid</dt><dd id="paid-time">00:00</dd></div>
            <div><dt>${role === "student" ? "Spent" : "Earned"}</dt><dd id="paid-amount">0 CKB</dd></div>
            ${role === "student" ? '<div><dt>Balance left</dt><dd id="balance"></dd></div>' : ""}
          </dl>
          <p id="call-error" role="status"></p>
        </section>
        <div class="actions">
          ${role === "tutor" ? '<button class="button secondary" id="pause">Pause</button>' : '<button class="button secondary" id="topup" hidden>Add 10 test CKB</button>'}
          <button class="button secondary" id="mic" aria-pressed="false">Mute mic</button>
          <button class="button secondary" id="cam" aria-pressed="false">Turn camera off</button>
          <button class="button" id="end">End lesson</button>
        </div>
        <p class="small">Keep this tab open during the lesson. Payments settle in 5-second steps.</p>
      </section>`;
    this.el<HTMLVideoElement>("local-video").srcObject = media;
    this.el<HTMLButtonElement>("end").onclick = event => {
      this.ending = true;
      (event.currentTarget as HTMLButtonElement).disabled = true;
      this.beat();
    };
    this.el<HTMLButtonElement>("pause")?.addEventListener("click", () =>
      this.send({ type: "pause", paused: !this.snapshot.lesson.paused }));
    this.el<HTMLButtonElement>("topup")?.addEventListener("click", () => void this.topUp());
    for (const id of ["mic", "cam"]) {
      this.el<HTMLButtonElement>(id).onclick = event => {
        const button = event.currentTarget as HTMLButtonElement;
        const muted = button.getAttribute("aria-pressed") !== "true";
        button.setAttribute("aria-pressed", String(muted));
        button.textContent = id === "mic" ? muted ? "Unmute mic" : "Mute mic"
          : muted ? "Turn camera on" : "Turn camera off";
        this.updateMeter();
      };
    }

    this.connection.ontrack = event => {
      this.el<HTMLVideoElement>("remote-video").srcObject = event.streams[0];
    };
    this.connection.onicecandidate = event => {
      if (event.candidate) this.send({ type: "signal", signal: { ice: event.candidate.toJSON() } });
    };
    this.connection.onconnectionstatechange = () => this.beat();
    this.connection.ondatachannel = event => this.setData(event.channel);
    for (const track of media.getTracks()) {
      track.enabled = false;
      this.connection.addTrack(track, media);
    }
    if (role === "student") this.setData(this.connection.createDataChannel("lesson", { ordered: false, maxRetransmits: 0 }));
    this.loop = window.setInterval(() => this.beat(), HEARTBEAT_MS);
    this.paymentLoop = window.setInterval(() => {
      if (this.lifetime.signal.aborted || !this.socket.connected || !navigator.onLine) return;
      if (!this.working && !this.sending && performance.now() >= this.nextAction) void this.advance();
    }, 250);
    window.addEventListener("beforeunload", this.confirmExit);
    this.beat();
  }

  private el<T extends HTMLElement>(id: string) { return this.container.querySelector<T>("#" + id)!; }

  private send(message: object) { this.socket.send({ id: this.snapshot.lesson.id, ...message }); }

  private confirmExit = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = "";
  };

  private setData(data: RTCDataChannel) {
    this.data = data;
    data.onmessage = event => {
      if (event.data === "pulse") this.heartbeat = performance.now();
    };
    data.onclose = () => this.beat();
  }

  receiveSignal(value: Wire) {
    this.rtcQueue = this.rtcQueue.then(async () => {
      if (value.description) {
        await this.connection.setRemoteDescription(value.description);
        for (const ice of this.pendingIce.splice(0)) await this.connection.addIceCandidate(ice);
        if (value.description.type === "offer") {
          await this.connection.setLocalDescription(await this.connection.createAnswer());
          this.send({ type: "signal", signal: { description: this.connection.localDescription } });
        }
      }
      if (value.ice) {
        if (this.connection.remoteDescription) await this.connection.addIceCandidate(value.ice);
        else this.pendingIce.push(value.ice);
      }
    }).catch(() => this.problem("Reconnecting the video…"));
  }

  update(snapshot: Snapshot) {
    this.snapshot = snapshot;
    if (snapshot.lesson.stage === "ended") {
      this.stop();
      this.finished(snapshot.lesson.id);
      return;
    }
    this.clockOffset = Math.max(this.clockOffset, snapshot.at - Date.now());
    this.setLease(snapshot.connected, snapshot.peerOnline);
    this.updateMeter();
  }

  setLease(connected: boolean, peerOnline = false) {
    const now = performance.now();
    if (peerOnline && !this.remoteOnline) {
      if (this.peerSeen) this.freeReconnectUntil = now + 60_000;
      this.peerSeen = true;
      this.settleAfter = now + 750;
    }
    if (!peerOnline) this.routeProbed = false;
    this.lease = connected ? now : Number.NEGATIVE_INFINITY;
    this.remoteOnline = peerOnline;
  }

  signallingChanged(connected: boolean) {
    if (connected) {
      if (this.reopenWallet) this.nextWalletCheck = 0;
      this.send({ type: "resume" });
      return;
    }
    this.setLease(false);
    this.walletBeat = Number.NEGATIVE_INFINITY;
    this.reopenWallet = true;
  }

  private paymentParams(invoice: Invoice) {
    // Fiber 0.10.1 rejects hop hints on ordinary invoices. A hinted payment
    // uses the verified invoice fields and the tutor settles the same hash.
    const target = this.hopHint ? {
      target_pubkey: this.snapshot.peer,
      payment_hash: invoice.hash,
      amount: hex(invoice.amount),
      final_tlc_expiry_delta: this.invoiceExpiryDelta,
      hop_hints: [this.hopHint],
    } : { invoice: invoice.address };
    return {
      ...target,
      timeout: "0x4",
      max_fee_rate: "0x19",
      max_fee_amount: feeLimit(invoice.amount),
    };
  }

  async pay(invoice: Invoice) {
    if (this.sending) return;
    if (!this.payable()) {
      this.send({ type: "not-sent", hash: invoice.hash });
      return;
    }
    this.sending = true;
    try {
      const result = await this.wallet.rpc<{ payment_hash: string }>("send_payment", this.paymentParams(invoice));
      if (result.payment_hash !== invoice.hash) throw new Error("Unexpected payment identifier");
      this.problem("");
    } catch {
      this.problem("Payment interrupted. Checking whether it went through…");
      try {
        await this.wallet.rpc("get_payment", { payment_hash: invoice.hash });
      } catch (error) {
        if (/not found|does not exist/i.test(String(error))) {
          this.routeProbed = false;
          this.send({ type: "not-sent", hash: invoice.hash });
        }
      }
    } finally {
      this.sending = false;
    }
  }

  private payable() {
    const now = performance.now();
    return !this.ending && this.rtc() && this.walletFresh() && this.socket.connected &&
      now >= this.settleAfter && now - this.lease < STALE_AFTER_MS && !this.snapshot.lesson.paused;
  }

  private rtc() {
    return navigator.onLine && this.connection.connectionState === "connected" &&
      this.data?.readyState === "open" && performance.now() - this.heartbeat < STALE_AFTER_MS;
  }

  private walletFresh() {
    return this.ready && !this.reopenWallet && performance.now() - this.walletBeat < STALE_AFTER_MS;
  }

  private async checkTransport() {
    this.checkingTransport = true;
    try {
      const online = await this.wallet.hubConnected();
      const now = performance.now();
      if (online && now - this.walletBeat >= STALE_AFTER_MS) {
        this.settleAfter = Math.max(this.settleAfter, now + 750);
        this.routeProbed = false;
      }
      if (!online) this.routeProbed = false;
      this.walletBeat = online ? now : Number.NEGATIVE_INFINITY;
    } catch {
      this.walletBeat = Number.NEGATIVE_INFINITY;
    } finally {
      this.checkingTransport = false;
    }
  }

  private beat() {
    if (this.lifetime.signal.aborted) return;
    this.socket.reconnectIfStale(STALE_AFTER_MS + HEARTBEAT_MS);
    if (this.ending) {
      this.send({ type: "end" });
      this.send({ type: "beat", rtc: false, wallet: false });
      this.updateMeter();
      return;
    }
    if (this.data?.readyState === "open") this.data.send("pulse");
    this.send({ type: "beat", rtc: this.rtc(), wallet: this.walletFresh() });
    if (!this.checkingTransport) void this.checkTransport();
    this.updateMeter();
    if (!this.socket.connected || !navigator.onLine) return;
    const rtcState = this.connection.connectionState;
    const restartVideo = rtcState === "failed" || rtcState === "disconnected" ||
      (rtcState === "connected" && performance.now() - this.heartbeat >= STALE_AFTER_MS);
    if (!this.connecting && this.role === "student" && performance.now() >= this.nextOffer &&
        (!this.began || restartVideo)) {
      void this.offer(this.began);
    }
    if (!this.connecting && !this.checkingWallet && performance.now() >= this.nextWalletCheck) void this.checkWallet();
  }

  private async offer(restart: boolean) {
    this.connecting = true;
    this.nextOffer = performance.now() + 3_000;
    try {
      if (this.connection.signalingState === "have-local-offer") {
        await this.connection.setLocalDescription({ type: "rollback" });
      }
      await this.connection.setLocalDescription(await this.connection.createOffer({ iceRestart: restart }));
      this.send({ type: "signal", signal: { description: this.connection.localDescription } });
      this.began = true;
    } catch {
      this.problem("Could not connect the video. Reconnecting…");
    } finally {
      this.connecting = false;
    }
  }

  private async checkWallet() {
    this.checkingWallet = true;
    this.nextWalletCheck = performance.now() + 2_500;
    try {
      if (this.reopenWallet) {
        this.walletBeat = Number.NEGATIVE_INFINITY;
        this.routeProbed = false;
        const { ready } = await api<{ ready: boolean }>("lesson-reconnect", { id: this.snapshot.lesson.id });
        if (!ready) return;
        await this.wallet.reconnect();
        this.reopenWallet = false;
      } else if (!this.walletFresh()) {
        await this.wallet.connect().catch(() => undefined);
      }
      const active = await channel(this.wallet);
      this.ready = Boolean(active);
      if (active) {
        this.balance = Number(BigInt(active.local_balance));
        return;
      }
      if (this.recoveryRequested) return;
      this.recoveryRequested = true;
      this.routeProbed = false;
      const found = await ensureChannel(this.wallet, text => this.problem(text), this.lifetime.signal);
      if (found.closed) this.send({ type: "recovery" });
      if (this.role === "student" && found.closed) await addCredit(true, this.lifetime.signal);
      this.balance = Number(BigInt(found.ready.local_balance));
      this.ready = true;
      this.problem("");
    } catch {
      if (!this.lifetime.signal.aborted) this.problem("Restoring your payment account. Payments are paused.");
    } finally {
      this.checkingWallet = false;
      this.recoveryRequested = false;
    }
  }

  private async advance() {
    this.nextAction = performance.now() + 250;
    if (!this.ready || !this.socket.connected) return;
    this.working = true;
    try {
      const invoice = this.snapshot.invoice;
      if (invoice?.sent) {
        await this.confirm(invoice);
        if (this.snapshot.invoice?.sent) return;
      }
      const lesson = this.snapshot.lesson;
      if (!this.payable()) return;
      if (this.role === "tutor" && !this.snapshot.invoice) {
        const amount = tickAmount(lesson.rate);
        const preimage = crypto.getRandomValues(new Uint8Array(32)).toHex();
        const ticket = await this.wallet.rpc<{ invoice_address: string; invoice: { data: { payment_hash: string } } }>(
          "new_invoice", { amount: hex(amount), currency: "Fibt", expiry: "0x258", payment_preimage: "0x" + preimage },
        );
        this.send({ type: "invoice", hash: ticket.invoice.data.payment_hash, address: ticket.invoice_address, amount });
        return;
      }
      if (this.role === "student" && lesson.freeLeftMs <= 0 && this.paidTimeLeft() <= PAY_AHEAD_MS &&
          invoice && !invoice.sent && !this.startRequested) {
        if (invoice.amount + Number(feeLimit(invoice.amount)) > this.balance) {
          this.problem("Demo balance is low. Add credit to continue.");
          return;
        }
        const { invoice: parsed } = await this.wallet.rpc<{
          invoice: { data: { payment_hash: string; attrs: {
            payee_public_key?: string;
            final_htlc_minimum_expiry_delta?: string;
          }[] }; amount: string };
        }>("parse_invoice", { invoice: invoice.address });
        const payee = parsed.data.attrs.find(attr => attr.payee_public_key)?.payee_public_key;
        if (Number(parsed.amount) !== invoice.amount || parsed.data.payment_hash !== invoice.hash ||
            payee !== this.snapshot.peer) throw new Error("The requested payment changed.");
        this.invoiceExpiryDelta = parsed.data.attrs.find(attr =>
          attr.final_htlc_minimum_expiry_delta)?.final_htlc_minimum_expiry_delta;
        if (!this.routeProbed) {
          const { hint } = await api<{ hint: HopHint | null }>("lesson-route", { id: lesson.id });
          if (!hint) throw new Error("The tutor's payment account is reconnecting.");
          this.hopHint = hint;
          await this.wallet.rpc("send_payment", { ...this.paymentParams(invoice), dry_run: true });
          this.routeProbed = true;
        }
        if (this.payable()) {
          this.startRequested = true;
          this.send({ type: "claim", hash: invoice.hash });
          window.setTimeout(() => { this.startRequested = false; }, 1_000);
        }
      }
    } catch (error) {
      console.debug("Payment retry", error instanceof Error ? error.message : String(error));
      this.problem("Payment paused. Trying again…");
      this.nextAction = performance.now() + 1_000;
    } finally {
      this.working = false;
    }
  }

  private async confirm(invoice: Invoice) {
    if (this.role === "student") {
      const already = this.paidIdentities.get(invoice.hash);
      if (already !== undefined) {
        this.send({ type: "paid", hash: invoice.hash, fee: already });
        return;
      }
      const payment = await this.wallet.rpc<{ status: string; fee: string }>(
        "get_payment", { payment_hash: invoice.hash },
      ).catch(error => {
        if (invoice.sentAt !== null && Date.now() - invoice.sentAt > 6_000 &&
            /not found|does not exist/i.test(String(error))) {
          // The socket may have dropped before the send instruction arrived.
          // Retry the same invoice only after the payer confirms no attempt exists.
          this.send({ type: "not-sent", hash: invoice.hash });
          return null;
        }
        throw error;
      });
      if (!payment) return;
      if (/^success$/i.test(payment.status)) {
        const fee = Number(BigInt(payment.fee));
        this.paidIdentities.set(invoice.hash, fee);
        this.send({ type: "paid", hash: invoice.hash, fee });
      } else if (/^failed$/i.test(payment.status)) {
        this.routeProbed = false;
        this.settleAfter = performance.now() + 1_000;
        this.send({ type: "failed", hash: invoice.hash });
      }
      return;
    }
    const received = await this.wallet.rpc<{ status: string }>("get_invoice", { payment_hash: invoice.hash });
    if (/^paid$/i.test(received.status)) this.send({ type: "received", hash: invoice.hash });
  }

  private paidTimeLeft() {
    return this.snapshot.lesson.paidUntil - (Date.now() + this.clockOffset);
  }

  private updateMeter() {
    const lesson = this.snapshot.lesson;
    const now = Date.now();
    const free = lesson.freeLeftMs > 0;
    const timeLeft = this.paidTimeLeft();
    const covered = timeLeft > 0;
    const grace = lesson.paidUntil > 0 && timeLeft > -PAYMENT_GRACE_MS;
    if (lesson.paidTicks > this.seenPaid) this.freeReconnectUntil = 0;
    const freeReconnect = performance.now() < this.freeReconnectUntil;
    const paymentConnection = performance.now() - this.lease < STALE_AFTER_MS;
    const mediaOn = !this.ending && !lesson.paused && this.rtc() && this.socket.connected && this.remoteOnline &&
      (free || freeReconnect || grace);
    for (const track of this.media.getTracks()) {
      const toggle = this.el<HTMLButtonElement>(track.kind === "audio" ? "mic" : "cam");
      track.enabled = mediaOn && toggle.getAttribute("aria-pressed") !== "true";
    }
    const remote = this.el<HTMLVideoElement>("remote-video");
    remote.muted = !mediaOn;
    const label = this.ending ? "Ending your lesson…" : lesson.paused ? "Paused for a break" : !this.rtc() || !this.socket.connected || !this.remoteOnline
      ? now - this.timerStarted < TICK_MS ? "Connecting your lesson…" : "Connection lost. Payments paused."
      : free ? "Free minutes" : (covered || grace) && paymentConnection ? "Payments live"
      : freeReconnect ? "Video restored. Payments are reconnecting."
      : this.recoveryRequested ? "Restoring your payment account…" : "Waiting for payment";
    if (this.status !== label) {
      this.status = label;
      this.el("call-status").textContent = label;
    }
    this.el("free-clock").textContent = free && label === "Free minutes" ? duration(lesson.freeLeftMs) + " left" : "";
    if (lesson.paidTicks > this.seenPaid) {
      this.seenPaid = lesson.paidTicks;
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
        this.el("payment-pulse").animate([{ opacity: .2, scale: "1" }, { opacity: 1, scale: "1.35" },
          { opacity: 1, scale: "1" }], { duration: 420 });
      }
    }
    this.el("paid-time").textContent = duration(lesson.paidTicks * TICK_MS);
    this.el("paid-amount").textContent = amountText(lesson.paid + (this.role === "student" ? lesson.fee : 0));
    if (this.role === "student") {
      const minutesLeft = Math.floor(this.balance / (1.02 * lesson.rate));
      this.el("balance").textContent = amountText(this.balance) + " · " + minutesLeft + " min";
      this.el<HTMLButtonElement>("topup").hidden = !this.ready || this.balance >= 200_000_000;
    } else {
      this.el("pause").textContent = lesson.paused ? "Resume" : "Pause";
    }
  }

  private problem(text: string) {
    const error = this.el("call-error");
    if (error) error.textContent = this.paidTimeLeft() > 0 ? "" : text;
  }

  private async topUp() {
    const button = this.el<HTMLButtonElement>("topup");
    button.disabled = true;
    try {
      await addCredit(true, this.lifetime.signal);
      this.problem("");
    } catch (error) {
      this.problem(String((error as Error).message));
    } finally {
      button.disabled = false;
    }
  }

  stop() {
    this.lifetime.abort();
    window.clearInterval(this.loop);
    window.clearInterval(this.paymentLoop);
    window.removeEventListener("beforeunload", this.confirmExit);
    this.connection.close();
    this.media.getTracks().forEach(track => track.stop());
  }
}
