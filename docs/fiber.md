# Payments and calls

LessonFare runs on CKB testnet. The current preview uses test CKB for lesson
rates and demo credit. The planned test-dollar version uses RUSD.
Test CKB has no cash value.

```mermaid
flowchart LR
  S["Student browser"] <-->|Video, audio, heartbeat| T["Tutor browser"]
  S -->|Signalling and receipt reports| A["LessonFare on Bun"]
  T -->|Signalling and receipt reports| A
  A --> D[("SQLite")]
  S -->|Fiber over WSS| H["Fiber hub 0.10.1"]
  H -->|Fiber over WSS| T
  A -->|Loopback RPC| H
  A -->|Demo funding transaction| C["CKB testnet"]
  H -->|Channel opens and closes| C
```

Both browsers run Fiber JS 0.10.1 in a worker. The SDK derives separate Fiber
and CKB keys from a passkey. The server verifies signatures from both keys on
a fresh challenge before it sponsors an account.

The treasury sends CKB to the browser's derived address. The hub opens the
channel and the browser contributes 100 CKB. The server waits for a confirmed
funding transaction and limits grants by passkey, network address and day.
The hub spaces out new channel requests so funding transactions have time
to spend their inputs. The app retries an interrupted negotiation with the
funds already in the browser's account.
Once the student's channel is ready, the hub sends the demo credit over Fiber.

The automated demo assigns an available tutor when the student requests
the lesson. Each tutor has a separate persistent browser profile. Chromium
keeps the current Fiber channel state in that profile across restarts.

The tutor creates an invoice for five seconds. The student checks its amount,
recipient and hash, then runs a route probe before the first payment. The
student can send only while both participants report a working call and
payment connection. The server requires heartbeats less than two seconds old.
The student asks to pay the next tick when 2.5 seconds of prepaid time
remain. The server allows one payment in flight per lesson. It carries any
unused prepaid time through a pause or disconnect.

Each browser reports what its own Fiber node observed. The payer reports the
fee after `get_payment` succeeds. The tutor reports receipt once
`get_invoice` returns `Paid`. The receipt counts a payment when both reports
match. It also records when the hub's channel balance changes by the amount
of the tick. The hub charges a 2% forwarding fee on the way to the tutor.

```mermaid
sequenceDiagram
  participant S as Student browser
  participant A as LessonFare
  participant H as Fiber hub
  participant T as Tutor browser
  S->>A: Fresh call and payment heartbeat
  T->>A: Fresh call and payment heartbeat
  T->>A: Invoice for 5 seconds
  A->>S: Amount, hash and invoice
  S->>S: Check amount, hash and tutor key
  S->>A: Claim tick within 2.5 seconds of expiry
  A->>H: Read the tutor channel balance
  A->>S: Authorize this tick
  S->>H: Fiber payment
  H->>T: Forward payment
  S->>A: Confirm payer success and fee
  T->>A: Confirm invoice paid
  A->>H: Check the tutor channel balance again
  A->>S: Update meter
  A->>T: Update meter
```

## Fiber 0.10.1 calls

| Step | Calls and parameters |
| --- | --- |
| Open an account | `connect_peer` with the hub address. `open_channel` with the 500 CKB hub contribution and forwarding fee. `accept_channel` with the temporary ID and the browser's 100 CKB contribution. Self-funded browsers may contribute 110 CKB. |
| Fund the trial | `list_channels` until both sides report ready. `send_payment` with the student's public key, demo amount and `keysend: true`. |
| Pay one tick | `new_invoice` with testnet currency, amount, expiry and preimage. `parse_invoice` to check hash, amount and recipient. `send_payment` with a route hint, explicit fee limits and a four-second timeout. A dry run checks the route before the first payment and after reconnecting. |
| Confirm | `get_payment` on the student, `get_invoice` on the tutor and `list_channels` on the hub. |
| Cash out | `shutdown_channel` with the tutor's shutdown script and `force: false`. |

## Failure modes

A lost connection stops new payments. A dropped channel can leave a payment
pending on chain. LessonFare tries to reconnect, then opens a replacement
channel if needed. The receipt shows when settlement is pending.

| Condition | App behavior |
| --- | --- |
| Heartbeat older than two seconds | Pause new payments until both browsers report the call and their hub connections again. |
| Reconnect with a stale route | Check the tutor's peer connection and channel at the hub, then probe the route again. Video can resume free of charge for up to 60 seconds while the payment route recovers. |
| Connected peer misses Fiber `Init` | Reset the stalled connection at the hub and reconnect from the browser. Use the funds already at the passkey address. |
| [Fiber #1791](https://github.com/nervosnetwork/fiber/issues/1791) | A drop during an in-flight payment can force-close a channel. Open a replacement account and show pending settlement on the receipt. |
| [Fiber #1560](https://github.com/nervosnetwork/fiber/issues/1560) and [#1785](https://github.com/nervosnetwork/fiber/issues/1785) | Retry stalled, unsigned channel negotiations. Keep funded transactions intact while they confirm. |
| Demo grant limit reached | Show the testnet address and faucet link. The browser can retry after funding. |
| NAT blocks direct WebRTC | The preview uses STUN and has no TURN relay. A restrictive network can block the call. |

The browser Fiber build has no watchtower. The hub is the browser's
counterparty in the preview. Watchtower coverage for user channels is
roadmap work before mainnet.

Fiber 0.10.1 checks for a missing peer acknowledgement after 30 seconds.
A separate check covers a stalled channel recovery after five minutes.
[Channel watchdog source](https://github.com/nervosnetwork/fiber/blob/v0.10.1/crates/fiber-lib/src/fiber/channel.rs)

## Run the checks

- `bun run check` checks types, heartbeat gating and account reconnects.
- `bun tests/live.ts` opens two Chrome contexts on the hosted site. Both
  contexts use virtual passkeys and synthetic camera and microphone input.
- `bun run test:outages` runs two browser nodes through the testnet hub.
  Set `LESSONFARE_HUB_SSH` to the test hub's SSH destination. The check
  requests testnet CKB for the two test wallets.
- `node tests/onboarding.ts` measures cold account openings on the hosted
  site. Use `LESSONFARE_OPENINGS` for the number of fresh accounts and
  `LESSONFARE_OPENINGS_PARALLEL` for the size of each batch. It writes the
  timings to `test-results/onboarding/openings.json`.

To repeat the outage rehearsal against the real app, run
`LESSONFARE_DROPS=20 bun tests/live.ts` on a test machine. Each browser has its
own HTTPS tunnel. The test breaks the selected browser's existing HTTPS
and WebSocket connections and refuses new ones for 5, 15 or 30 seconds.
Both browsers still verify the site's TLS certificate. The test uses real
Fiber payments and synthetic video and audio. Its results go in
`test-results/live/outages.json`.

Use `node tests/demo.ts` for the one-browser demo check. The test needs
Playwright and a current Chromium. On a Docker test host, set
`LESSONFARE_DROPS=20` and `LESSONFARE_TEST_INGRESS` to the shared ingress
address for the app and hub. The test detaches the student container's
network and checks that WebRTC receives zero video bytes while detached.
It waits for a fresh payment after reconnecting. Results go in
`test-results/demo/network-cuts.json`.

## CKB payments measured on December 4

Two browser nodes sent 500 sequential testnet keysend payments through
the live hub. The payer reported success on all 500 and the tutor's available
balance increased after each payment. Each payment sent 0.01 CKB and paid a
2% forwarding fee of 0.0002 CKB. The median took 290 ms and the 95th percentile
took 315 ms, measured from payment request to browser confirmation. The test
reached the hub over a local network.
[Payment hashes and timings](evidence/ckb-baseline.json)

A separate cash-out from the hosted tutor page closed cooperatively and
committed on CKB testnet. The app displayed the settlement link after
confirmation.
[Confirmed cash-out](https://pudge.explorer.nervos.org/transaction/0x95a6613fe4e6acc3d810890e739049639f42611cf671a92d846f88d4384e6da4)

## Hosted CKB lesson rehearsal on December 4

The two browsers completed a hosted lesson with a manual pause and 20
connection cuts. Both browsers resumed payments after all 20 cuts. The
test included seven 5-second cuts, seven 15-second cuts and six 30-second
cuts. The connected browser showed the pause after 199 to 400 ms.
The proxy broke HTTPS and WebSockets. It left the peer-to-peer video path
intact. The pause times measure a clean socket break.
[Outage observations](evidence/ckb-outages.json)

The original two payment channels stayed open throughout the cuts. The
shared receipt shows 22 confirmed payments, four failed attempts and zero
pending payments. The student spent 0.2244 CKB, including 0.0044 CKB in
forwarding fees.
[Hosted test receipt](https://lessonfare.geiser.cloud/r/5caeaec1-e59f-4801-8f8d-5fbe6a4f8373)

The tutor in the same rehearsal cashed out from its original channel. The
cooperative close committed on-chain and the app displayed its explorer link.
[Rehearsal cash-out](https://pudge.explorer.nervos.org/transaction/0x89181c4db74bc01f029b19bf97233ccbdce9ec4479946e755ff078ce9f680313)

## One-browser demo measured on December 4

A fresh Chromium profile ran the hosted demo from a Linux container.
Passkey to first payment took 120 seconds. After setup, 30 seconds of
paid time settled in 30.4 seconds of wall time, or 98.7%. The browser
reported no waiting states in that interval. The hub also verified the
first seven payments.
[Cadence data](evidence/hosted/cadence.json)

On release `734b5f7`, a LAN repeat recorded five more paid ticks in
24.8 seconds after the first two confirmations. The browser showed no
waiting states in that run. A separate run over the internet took longer while
the tutor host was under heavy load. The five-second target depends on
both browsers processing payments on time.
[Current-release cadence data](evidence/hosted/cadence-current-release.json)

After the demo tutor switched to a private channel, a new student took
140 seconds from passkey to first payment. The same student repeated the
lesson in the same browser. The next passkey-to-payment interval was
6 seconds.
[New and returning student timings](evidence/hosted/demo-onboarding.json)

## Network detachment rehearsal on December 4

The test detached the student container from its Docker network 20
times. The test included seven 5-second cuts, seven 15-second cuts and
six 30-second cuts. The student received zero video bytes after each
pause and before each restore.

The student UI paused in 88 to 530 ms. Video and the meter resumed in
3.23 to 13.95 seconds after restore. The first new payment settled in
3.91 to 19.26 seconds. All 20 cuts recovered. The original channels
remained ready. The receipt has 23 hub-confirmed payments and zero
pending payments.
[Cut data](evidence/hosted/rehearsal-20-cuts.json)
[Shared receipt](https://lessonfare.geiser.cloud/r/57432229-7400-4bc4-bab1-bc3151ab8b16)

A separate 15-second tutor cut paused the student's display in 1.97
seconds. The call resumed and both browsers opened the same receipt
with three hub-confirmed payments.
[Tutor-cut receipt](https://lessonfare.geiser.cloud/r/51d93a93-70bf-4544-824b-c408d1a0d324)

In the recorded lesson, the student lost its network connection for 15
seconds. The tutor's meter paused after 2.53 seconds. The first new
payment settled 7.80 seconds after the connection returned. The receipt
shows 11 payments confirmed by both browsers and the hub, with none pending.
The tutor's cooperative cash-out then committed on CKB testnet.
[Paused call](evidence/hosted/connection-lost.png) ·
[Recorded lesson receipt](https://lessonfare.geiser.cloud/r/17395a53-b1d7-459d-aa37-cec8e3d4d2ab) ·
[Committed cash-out](https://explorer.ckbccc.com/testnet/tx/0x70491fae868aca3a9b485a25de5fff0084bac1c6f7683eb96fe5bd0a849f9c69)
