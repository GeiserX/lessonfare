import { BASE, TICK_SECONDS, type Invoice, type Lesson, type Role, type Tutor } from "../src/protocol.ts";
import {
  addCredit, amountText, api, ApiError, channel, duration, ensureChannel, html, pause, rateText, Signal, unlock, waitForHub, type Wallet,
} from "./client.ts";
import { Call } from "./call.ts";

const app = document.querySelector<HTMLElement>("#app")!;
type Message = Record<string, unknown>;
type Snapshot = { lesson: Lesson; peer: string; invoice: Invoice | null; connected: boolean; peerOnline: boolean; at: number };
type Tick = { hash: string; sentAt: number; amount: number; fee: number; paid: boolean; received: boolean; failed: boolean; hubConfirmed: boolean };
let wallet: Wallet;
let signingIn: ReturnType<typeof unlock> | undefined;
let openingAccount: ReturnType<typeof ensureChannel> | undefined;
let accountProgress: { text: string; step: number } | undefined;
let socket: Signal;
let media: MediaStream;
let call: Call | null = null;
let setup: Promise<void> | null = null;
let queuedSignals: Parameters<Call["receiveSignal"]>[0][] = [];
let lastLesson: Lesson | null = null;

function freeMinutes(minutes: number) {
  return minutes + (minutes === 1 ? " free minute" : " free minutes");
}

function receiptDate(timestamp: number) {
  return new Date(timestamp).toLocaleString(undefined, { timeZoneName: "short" });
}

function output(text: string) {
  const node = app.querySelector<HTMLElement>("#progress");
  if (node && node.textContent !== text) node.textContent = text;
}

const fundingHelp = `
  <progress id="account-progress" max="3" value="0" aria-label="Payment account setup" hidden></progress>
  <section id="funding-help" class="stack" hidden>
    <p>Send at least 172 test CKB to your account, then check again once the transfer confirms.</p>
    <label>Your testnet address<input id="funding-address" readonly></label>
    <div class="actions">
      <a class="button secondary" href="https://faucet.nervos.org/" target="_blank" rel="noopener noreferrer">Open the testnet faucet</a>
      <button type="button" class="button secondary" id="recheck-funding">Check again</button>
    </div>
  </section>
  <details id="judge-access">
    <summary>Have a judge code?</summary>
    <label>Judge code<input id="judge-code" type="password" autocomplete="off" maxlength="128"></label>
  </details>`;

async function useJudgeCode() {
  const input = app.querySelector<HTMLInputElement>("#judge-code");
  if (!input?.value.trim()) return;
  await api("judge-code", { code: input.value });
  input.value = "";
  app.querySelector("#judge-access")?.setAttribute("hidden", "");
}

function showFundingHelp(error: unknown) {
  if (!(error instanceof ApiError) || error.code !== "funding_required") return;
  const help = app.querySelector<HTMLElement>("#funding-help");
  if (!help) return;
  help.querySelector<HTMLInputElement>("#funding-address")!.value = wallet.address;
  help.hidden = false;
}

function message(error: unknown) {
  if (!(error instanceof Error)) return "Try again in a moment.";
  if (error instanceof DOMException && ["NotAllowedError", "NotFoundError"].includes(error.name)) {
    return "Allow access to your camera and mic or passkey, then try again.";
  }
  if (error.name === "TimeoutError" || /timed out|failed to fetch/i.test(error.message)) {
    return "The connection took too long. Try again in a moment.";
  }
  if (/ErrorObject|RPC error|failed to init contracts|sharedarraybuffer/i.test(error.message)) {
    return "LessonFare could not open your payment account. Try again in a moment.";
  }
  return error.message;
}

function handleSocket(message: Message) {
  if (message.type === "signal") {
    const value = message.signal as Parameters<Call["receiveSignal"]>[0];
    if (call) call.receiveSignal(value);
    else if (queuedSignals.length < 100) queuedSignals.push(value);
    return;
  }
  if (message.type === "lease") {
    call?.setLease(message.connected === true, message.peerOnline === true);
    return;
  }
  if (message.type === "send") {
    void call?.pay(message.invoice as Invoice);
    return;
  }
  if (message.type !== "lesson") return;
  const snap = message as unknown as Snapshot;
  const { lesson } = snap;
  const role = message.role as Role;
  lastLesson = lesson;
  if (call) {
    call.update(snap);
    return;
  }
  if (lesson.stage === "ended") {
    stopMedia();
    if (lesson.startedAt) location.assign("/r/" + lesson.id);
    else output(lesson.reason ?? "Lesson request ended.");
    return;
  }
  if (lesson.stage === "waiting") {
    waiting(lesson, role);
    return;
  }
  if (!setup) {
    setup = (async () => {
      try {
        await getMedia();
        if (lastLesson?.stage !== "active") return;
        call = new Call(app, wallet, socket, media, role, snap, id => {
          call = null;
          location.assign("/r/" + id);
        });
        for (const signal of queuedSignals.splice(0)) call.receiveSignal(signal);
      } catch (error) {
        output(messageForMedia(error));
      } finally {
        setup = null;
      }
    })();
  }
}

async function signIn() {
  signingIn ??= unlock(output).then(result => {
    wallet = result.wallet;
    socket = new Signal(handleSocket, connected => call?.signallingChanged(connected));
    return result;
  }).catch(error => {
    signingIn = undefined;
    throw error;
  });
  return (await signingIn).session;
}

function drawAccountProgress() {
  if (!accountProgress) return;
  const bar = app.querySelector<HTMLProgressElement>("#account-progress");
  if (bar) {
    bar.value = accountProgress.step;
    bar.hidden = false;
    output(accountProgress.text);
  }
}

function prepareAccount() {
  openingAccount ??= (async () => {
    await useJudgeCode();
    return ensureChannel(wallet, (text, step) => {
      accountProgress = { text, step };
      drawAccountProgress();
    });
  })().finally(() => { openingAccount = undefined; });
  return openingAccount;
}

function messageForMedia(error: unknown) {
  return error instanceof DOMException
    ? "LessonFare needs permission to use your camera and microphone."
    : message(error);
}

async function getMedia() {
  if (media?.getTracks().some(track => track.readyState === "live")) return media;
  media = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  return media;
}

function stopMedia() {
  media?.getTracks().forEach(track => track.stop());
}

function waiting(lesson: Lesson, role: Role) {
  app.innerHTML = `
    <section class="panel stack">
      <h1>${role === "tutor" ? html(lesson.student) + " wants a lesson" : "Waiting for " + html(lesson.tutor)}</h1>
      <p>${amountText(lesson.rate)} per minute${lesson.freeSeconds ? " · " + freeMinutes(lesson.freeSeconds / 60) : ""}</p>
      <p id="progress" role="status">${role === "student" ? "Your tutor can accept the request when they are ready." : ""}</p>
      <div class="actions">
        ${role === "tutor" ? '<button class="button" id="accept">Accept lesson</button>' : ""}
        <button class="button secondary" id="cancel">${role === "student" ? "Cancel request" : "Decline"}</button>
      </div>
    </section>`;
  app.querySelector("#cancel")?.addEventListener("click", () => {
    socket.send({ type: "end", id: lesson.id });
    location.assign(role === "tutor" ? "/teach" : "/");
  });
  app.querySelector("#accept")?.addEventListener("click", async () => {
    try {
      await getMedia();
      socket.send({ type: "accept", id: lesson.id });
    } catch (error) {
      output(messageForMedia(error));
    }
  });
}

async function profilePhoto(file: FormDataEntryValue | null) {
  if (!(file instanceof File) || !file.size) return null;
  if (file.size > 12_000_000) throw new Error("Choose a photo smaller than 12 MB.");
  const source = await createImageBitmap(file).catch(() => {
    throw new Error("Choose a JPEG, PNG or WebP photo.");
  });
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const size = Math.min(source.width, source.height);
    canvas.getContext("2d")!.drawImage(source, (source.width - size) / 2,
      (source.height - size) / 2, size, size, 0, 0, canvas.width, canvas.height);
    const photo = canvas.toDataURL("image/webp", .66);
    if (!photo.startsWith("data:image/webp;") || photo.length > 9_000) {
      throw new Error("Choose a smaller JPG, PNG or WebP photo.");
    }
    return photo;
  } finally {
    source.close();
  }
}

export function teach() {
  app.innerHTML = `
    <section class="panel stack">
      <h1>Teach on LessonFare</h1>
      <button type="button" class="quiet" id="setup-account">Start payment account setup</button>
      <form id="profile-form" class="stack">
        <label>Display name<input name="name" required maxlength="48" autocomplete="nickname"></label>
        <label>One-line introduction<input name="bio" maxlength="160" placeholder="Conversation practice for adults"></label>
        <label>Languages<input name="languages" required maxlength="90" placeholder="English"></label>
        <label>Profile photo (optional)<input name="photo" type="file" accept="image/jpeg,image/png,image/webp"></label>
        <div class="fields">
          <label>Rate per minute in test CKB<input name="rate" type="number" min=".01" max="5" step=".01" value=".12" required></label>
          <label>Free first minutes<input name="free" type="number" min="0" max="10" step="1" value="0" required></label>
        </div>
        <button class="button">Create with passkey</button>
      </form>
      <button class="quiet" id="return">I already have a tutor page</button>
      <p id="progress" role="status"></p>
      ${fundingHelp}
    </section>`;
  const form = app.querySelector<HTMLFormElement>("#profile-form")!;
  const button = form.querySelector<HTMLButtonElement>("button")!;
  const returnButton = app.querySelector<HTMLButtonElement>("#return")!;
  const setupButton = app.querySelector<HTMLButtonElement>("#setup-account")!;
  async function setupAccount() {
    if (setupButton.disabled) return;
    setupButton.disabled = true;
    try {
      await signIn();
      await prepareAccount();
      app.querySelector("#funding-help")?.setAttribute("hidden", "");
    } catch (error) {
      output(message(error));
      showFundingHelp(error);
    } finally {
      setupButton.disabled = false;
    }
  }
  setupButton.onclick = () => void setupAccount();
  app.querySelector("#recheck-funding")?.addEventListener("click", () => void setupAccount());
  async function continueAsTutor(existing: boolean) {
    button.disabled = returnButton.disabled = true;
    try {
      const session = await signIn();
      if (!existing) void prepareAccount().catch(error => {
        output(message(error));
        showFundingHelp(error);
      });
      let tutor = session.tutor;
      if (!existing) {
        const fields = new FormData(form);
        tutor = await api<Tutor>("tutor", {
          name: fields.get("name"), bio: fields.get("bio"), languages: fields.get("languages"),
          photo: await profilePhoto(fields.get("photo")),
          rate: Math.round(Number(fields.get("rate")) * BASE), freeMinutes: Number(fields.get("free")),
        });
      }
      if (!tutor) throw new Error("Create your tutor page to continue.");
      if (!lastLesson || lastLesson.stage === "ended") tutorHome(tutor);
    } catch (error) {
      output(message(error));
    } finally {
      button.disabled = returnButton.disabled = false;
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    void continueAsTutor(false);
  };
  returnButton.onclick = () => void continueAsTutor(true);
}

function tutorHome(tutor: Tutor) {
  const url = location.origin + "/t/" + tutor.handle;
  app.innerHTML = `
    <section class="panel stack">
      <h1>${html(tutor.name)}</h1>
      <p>${html(rateText(tutor.rate, "min"))} · ${amountText(tutor.rate * 60)}/hour</p>
      <label>Your lesson link<input id="share-link" value="${html(url)}" readonly></label>
      <div class="actions">
        <button class="button secondary" id="copy">Copy link</button>
        <a class="button secondary" href="https://wa.me/?text=${encodeURIComponent(url)}" target="_blank" rel="noopener noreferrer">Share on WhatsApp</a>
      </div>
      <label class="switch"><input id="available" type="checkbox"> I'm available now</label>
      <p id="progress" role="status">Set yourself as available when you’re ready to teach.</p>
      ${fundingHelp}
      <button class="quiet" id="earnings">View earnings and cash out</button>
    </section>`;
  app.querySelector("#copy")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(url);
      output("Lesson link copied.");
    } catch {
      app.querySelector<HTMLInputElement>("#share-link")!.select();
      output("Select and copy your lesson link.");
    }
  });
  const available = app.querySelector<HTMLInputElement>("#available")!;
  available.checked = tutor.available;
  drawAccountProgress();
  async function changeAvailability(desired: boolean) {
    if (available.disabled) return;
    available.disabled = true;
    try {
      if (desired) {
        await prepareAccount();
        app.querySelector("#funding-help")?.setAttribute("hidden", "");
      }
      await api("available", { available: desired });
      available.checked = desired;
      output(desired ? "You’re available for a lesson. Keep this tab open." : "You’re unavailable for new lessons.");
    } catch (error) {
      available.checked = !desired;
      output(message(error));
      showFundingHelp(error);
    } finally {
      available.disabled = false;
    }
  }
  available.onchange = () => void changeAvailability(available.checked);
  app.querySelector("#recheck-funding")?.addEventListener("click", () => void changeAvailability(true));
  app.querySelector("#earnings")?.addEventListener("click", () => void earnings(tutor));
}

async function earnings(tutor: Tutor) {
  app.innerHTML = `
    <section class="panel stack">
      <h1>Your earnings</h1>
      <dl><div><dt>Available earnings</dt><dd id="cash-balance">Checking…</dd></div>
        <div><dt>Settled test CKB</dt><dd id="settled-balance">Checking…</dd></div>
        <div><dt>Today</dt><dd id="today">0 CKB</dd></div><div><dt>Past 7 days</dt><dd id="week">0 CKB</dd></div></dl>
      <p id="progress" role="status"></p>
      <div id="history"></div>
      <button class="button" id="cash" disabled>Cash out to your passkey account</button>
      <details>
        <summary>Send settled CKB to another address</summary>
        <form class="stack" id="withdraw">
          <p>After cash-out settles, you can send funds to any CKB testnet address.</p>
          <label>Recipient’s testnet address<input name="destination" required maxlength="360" spellcheck="false" autocomplete="off"></label>
          <label>Amount in test CKB<input name="amount" required type="text" inputmode="decimal" maxlength="20"></label>
          <label class="switch"><input type="checkbox" name="sendAll"> Send all settled CKB after the network fee</label>
          <button class="button secondary">Send test CKB</button>
          <p id="withdraw-status" role="status"></p>
        </form>
      </details>
      <button class="quiet" id="back">Back to your tutor page</button>
    </section>`;
  app.querySelector("#back")?.addEventListener("click", () => tutorHome(tutor));
  const settled = app.querySelector("#settled-balance")!;
  async function refreshBalance() {
    settled.textContent = await wallet.settledBalance().then(amountText, () => "Unavailable");
  }
  void refreshBalance();
  const withdraw = app.querySelector<HTMLFormElement>("#withdraw")!;
  const amountInput = withdraw.querySelector<HTMLInputElement>("[name=amount]")!;
  const sendAll = withdraw.querySelector<HTMLInputElement>("[name=sendAll]")!;
  sendAll.onchange = () => { amountInput.disabled = sendAll.checked; };
  withdraw.onsubmit = async event => {
    event.preventDefault();
    const fields = new FormData(withdraw);
    const destination = String(fields.get("destination")).trim();
    const amount = sendAll.checked ? null : String(fields.get("amount")).trim();
    if (!confirm(`Send ${amount === null ? "all settled test CKB after the network fee" : amount + " test CKB"} to ${destination}?`)) return;
    const send = withdraw.querySelector<HTMLButtonElement>("button")!;
    const status = withdraw.querySelector("#withdraw-status")!;
    send.disabled = true;
    status.textContent = "Submitting the transfer…";
    try {
      const hash = await wallet.sendOnChain(destination, amount);
      if (!/^0x[a-f0-9]{64}$/.test(hash)) throw new Error("Could not read the transfer reference.");
      status.innerHTML = `Transfer submitted. <a href="https://pudge.explorer.nervos.org/transaction/${hash}" target="_blank" rel="noopener noreferrer">Track transfer</a>`;
      withdraw.reset();
      amountInput.disabled = false;
      void refreshBalance();
    } catch (error) {
      status.textContent = message(error);
    } finally {
      send.disabled = false;
    }
  };
  try {
    const { lessons } = await api<{ lessons: Lesson[] }>("earnings");
    output("Reconnecting your payment account…");
    await waitForHub(wallet);
    output("");
    const active = await channel(wallet);
    const local = active ? Number(BigInt(active.local_balance)) : 0;
    const now = Date.now();
    const total = (age: number) => lessons.filter(lesson => now - (lesson.endedAt ?? 0) < age)
      .reduce((sum, lesson) => sum + lesson.paid, 0);
    app.querySelector("#today")!.textContent = amountText(total(86_400_000));
    app.querySelector("#week")!.textContent = amountText(total(7 * 86_400_000));
    app.querySelector("#cash-balance")!.textContent = amountText(local);
    app.querySelector("#history")!.innerHTML = lessons.length
      ? '<ul class="receipts">' + lessons.map(lesson => `<li><a href="/r/${html(lesson.id)}">${html(lesson.student)}</a><span>${amountText(lesson.paid)}</span></li>`).join("") + "</ul>"
      : "<p>Your lesson receipts will appear here.</p>";
    if (!active) return;
    const cash = app.querySelector<HTMLButtonElement>("#cash")!;
    cash.disabled = false;
    cash.onclick = async () => {
      if (lastLesson?.stage === "active" || lastLesson?.stage === "waiting") {
        output("End your lesson before cashing out.");
        return;
      }
      const confirmed = window.confirm("Cash out to your passkey account? A new payment account opens next time you go live.");
      if (!confirmed) return;
      cash.disabled = true;
      try {
        await api("available", { available: false });
        await waitForHub(wallet);
        await wallet.rpc("shutdown_channel", {
          channel_id: active.channel_id,
          close_script: wallet.lockScript,
          fee_rate: "0x3e8",
          force: false,
        });
        output("Your cash-out is settling on the test network.");
        const old = active.channel_id;
        for (let attempt = 0; attempt < 60; attempt++) {
          await pause(3_000);
          const { channels } = await wallet.rpc<{ channels: { channel_id: string; shutdown_transaction_hash?: string }[] }>(
            "list_channels", { include_closed: true },
          );
          const hash = channels.find(row => row.channel_id === old)?.shutdown_transaction_hash;
          if (hash && /^0x[a-f0-9]{64}$/.test(hash)) {
            const progress = app.querySelector("#progress")!;
            progress.innerHTML = `Cash-out sent. <a href="https://pudge.explorer.nervos.org/transaction/${hash}" target="_blank" rel="noopener noreferrer">Track settlement</a>`;
            void refreshBalance();
            break;
          }
        }
      } catch {
        output("Cash-out could not start. Keep this tab open and try again.");
        cash.disabled = false;
      }
    };
  } catch (error) {
    output(message(error));
  }
}

export async function tutorCard(handle: string) {
  try {
    bookingCard(await api<Tutor>("tutor/" + handle), handle);
  } catch {
    app.innerHTML = '<section class="panel stack"><h1>Tutor unavailable</h1><p>Check the link your tutor sent you.</p><a href="/join">Open a lesson link</a></section>';
  }
}

function bookingCard(tutor: Tutor, handle?: string) {
    app.innerHTML = `
      <section class="panel stack">
        <p class="eyebrow"><span class="dot"></span> ${tutor.available ? "Available now" : "Away right now"}</p>
        ${tutor.photo ? `<img class="tutor-photo" src="${html(tutor.photo)}" width="112" height="112" alt="">` : ""}
        <h1>${html(tutor.name)}</h1>
        ${tutor.bio ? "<p>" + html(tutor.bio) + "</p>" : ""}
        <p>${html(tutor.languages)} · ${html(rateText(tutor.rate, "min"))} · ${amountText(tutor.rate * 60)}/hour</p>
        <p class="small">Test CKB has no cash value.</p>
        ${tutor.freeMinutes ? "<p>" + freeMinutes(tutor.freeMinutes) + " for new students.</p>" : ""}
        <form id="booking" class="stack">
          <label>Your display name<input name="name" required maxlength="48" autocomplete="nickname"></label>
          <button class="button">${tutor.available ? "Continue with passkey" : "Check availability"}</button>
        </form>
        <div id="device" class="stack" hidden>
          <video autoplay playsinline muted aria-label="Your camera preview"></video>
          <button class="quiet" id="speaker" type="button">Play speaker test</button>
        </div>
        <p id="progress" role="status"></p>
        ${fundingHelp}
      </section>`;
    app.querySelector("#speaker")?.addEventListener("click", async () => {
      const audio = new AudioContext();
      try {
        await audio.resume();
        const tone = audio.createOscillator();
        const volume = audio.createGain();
        tone.frequency.value = 440;
        volume.gain.value = .08;
        tone.connect(volume).connect(audio.destination);
        tone.onended = () => { void audio.close(); };
        tone.start();
        tone.stop(audio.currentTime + .45);
      } catch {
        output("The speaker test could not play.");
        await audio.close();
      }
    });
    const form = app.querySelector<HTMLFormElement>("#booking")!;
    const button = form.querySelector<HTMLButtonElement>("button")!;
    app.querySelector("#recheck-funding")?.addEventListener("click", () => {
      if (!button.disabled) form.requestSubmit();
    });
    form.onsubmit = async event => {
      event.preventDefault();
      if (!tutor.available) {
        if (handle) await tutorCard(handle);
        return;
      }
      const name = String(new FormData(form).get("name")).trim();
      button.disabled = true;
      try {
        await signIn();
        const account = prepareAccount();
        void account.catch(error => {
          output(message(error));
          showFundingHelp(error);
        });
        const device = app.querySelector<HTMLDivElement>("#device");
        if (!device) return;
        output("Check your camera and microphone while your account opens.");
        const stream = await getMedia();
        device.hidden = false;
        device.querySelector("video")!.srcObject = stream;
        const { ready } = await account;
        app.querySelector("#funding-help")?.setAttribute("hidden", "");
        const hasCredit = BigInt(ready.local_balance) >= BigInt(2 * BASE);
        button.textContent = hasCredit ? "Request lesson" : "Get 10 test CKB and request lesson";
        output(hasCredit ? "Your payment account is ready." : "You can use demo credit for this lesson.");
        form.onsubmit = async join => {
          join.preventDefault();
          button.disabled = true;
          try {
            await useJudgeCode();
            const ready = await channel(wallet);
            if (!ready || BigInt(ready.local_balance) < BigInt(2 * BASE)) {
              output("Adding demo credit…");
              await addCredit();
            }
            button.textContent = "Request lesson";
            await api<Lesson>(handle ? "join" : "demo", { handle, name });
          } catch (error) {
            output(message(error));
            button.disabled = false;
          }
        };
        button.disabled = false;
      } catch (error) {
        output(message(error));
        button.disabled = false;
        showFundingHelp(error);
      }
    };
}

export async function demo() {
  const { tutor } = await api<{ tutor: Tutor | null }>("demo").catch(() => ({ tutor: null }));
  if (tutor) {
    bookingCard(tutor);
    return;
  }
  app.innerHTML = `
    <section class="panel stack">
      <h1>Try a demo lesson</h1>
      <p>All demo tutors are busy. Try again in a minute.</p>
      <button class="button" id="retry-demo">Check again</button>
      <a href="/teach">Teach your own lesson</a>
    </section>`;
  app.querySelector("#retry-demo")?.addEventListener("click", () => void demo());
}

export async function showReceipt(id: string) {
  try {
    const lesson = await api<Lesson & { ticks: Tick[] }>("receipt/" + id);
    const start = lesson.startedAt ? receiptDate(lesson.startedAt) : "Didn’t start";
    app.innerHTML = `
      <section class="panel stack receipt">
        <h1>Lesson receipt</h1>
        <p>${html(lesson.student)} with ${html(lesson.tutor)} · ${html(lesson.reason ?? "")}</p>
        <dl><div><dt>Started</dt><dd>${html(start)}</dd></div>
          <div><dt>Ended</dt><dd>${html(lesson.endedAt ? receiptDate(lesson.endedAt) : "")}</dd></div>
          <div><dt>Time paid</dt><dd>${duration(lesson.paidTicks * TICK_SECONDS * 1_000)}</dd></div>
          <div><dt>Free time used</dt><dd>${duration(lesson.freeSeconds * 1_000 - lesson.freeLeftMs)}</dd></div>
          <div><dt>Time paused</dt><dd>${duration(lesson.pausedMs)}</dd></div>
          <div><dt>Rate</dt><dd>${html(rateText(lesson.rate, "min"))}</dd></div>
          <div><dt>Paid to tutor</dt><dd>${amountText(lesson.paid)}</dd></div>
          <div><dt>LessonFare fee (2%)</dt><dd>${amountText(lesson.fee)}</dd></div>
          <div><dt>Total spent</dt><dd>${amountText(lesson.paid + lesson.fee)}</dd></div>
        </dl>
        <p>Payments confirmed by both sides · ${lesson.paidTicks} of ${lesson.paidTicks + lesson.pendingTicks}</p>
        ${lesson.hubConfirmedTicks ? `<p>Confirmed by the student, tutor and LessonFare hub · ${lesson.hubConfirmedTicks} of ${lesson.paidTicks}</p>` : ""}
        ${lesson.settlementPending ? "<p>An earlier payment account is still settling on the test network.</p>" : ""}
        ${lesson.ticks.length ? `<details><summary>Show payments</summary><ul class="ticks">${lesson.ticks.map(tick =>
          `<li><strong>${amountText(tick.amount)}</strong> · ${tick.hubConfirmed ? "Confirmed by all three" : tick.paid && tick.received ? "Confirmed by both sides" : tick.failed ? "Failed" : "Pending confirmation"}
             <time>${html(receiptDate(tick.sentAt))}</time><code>${html(tick.hash)}</code></li>`).join("")}</ul></details>` : ""}
        <a href="/">Back to LessonFare</a>
      </section>`;
  } catch {
    app.innerHTML = '<section class="panel stack"><h1>Receipt unavailable</h1><p>Check the lesson receipt link and try again.</p><a href="/">Back to LessonFare</a></section>';
  }
}
