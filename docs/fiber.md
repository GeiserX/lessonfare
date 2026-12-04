# Payments and calls

LessonFare runs on CKB testnet. The current preview uses test CKB for lesson
rates and demo credit. The planned test-dollar version uses RUSD.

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
Once the student's channel is ready, the hub sends the demo credit over Fiber.

The tutor creates an invoice for five seconds. The student checks its amount,
recipient and hash, then runs a route probe before the first payment. The
student can send only while both participants report a working call and
payment connection. The server requires heartbeats less than two seconds old.

Each browser reports what its own Fiber node observed. The payer reports the
fee after `get_payment` succeeds. The tutor reports receipt once
`get_invoice` returns `Paid`. The receipt counts a payment when both reports
match. The hub charges a 2% forwarding fee on the way to the tutor.

A lost connection stops new payments. A dropped channel can leave a payment
pending on chain. LessonFare tries to reconnect, then opens a replacement
channel if needed. The receipt shows when settlement is pending.

Fiber 0.10.1 checks for a missing peer acknowledgement after 30 seconds.
A separate check covers a stalled channel recovery after five minutes.
[Channel watchdog source](https://github.com/nervosnetwork/fiber/blob/v0.10.1/crates/fiber-lib/src/fiber/channel.rs)

## Run the checks

- `bun run check` checks types and runs the heartbeat tests.
- `bun tests/live.ts` opens two Chrome contexts on the hosted site. Both
  contexts use virtual passkeys and synthetic camera and microphone input.
- `bun run test:outages` runs two browser nodes through the testnet hub. It needs
  SSH access to the hub host. It requests testnet CKB for the two test wallets.

To repeat the outage rehearsal against the real app, run
`LESSONFARE_DROPS=20 bun tests/live.ts` on a test machine. Each browser has its
own HTTPS tunnel. The test breaks the selected browser's existing HTTPS
and WebSocket connections and refuses new ones for 5, 15 or 30 seconds.
Both browsers still verify the site's TLS certificate. The test uses real
Fiber payments and synthetic video and audio. Its results go in
`test-results/live/outages.json`.

## Deploy a release

1. Build the committed revision on test host or the test host. Compress the files
   in `dist/assets` with `gzip -n -k`.
2. Copy `dist/index.html`, `dist/assets` and `dist/server.js` to a new release
   directory for the revision on the deployment host.
3. Point the `lessonfare` stack at the new directory. Commit and push the
   [stack](https://example.com/lessonfare-deployment)
   to let the webhook recreate the app.
4. Check that the public site serves the new revision with both cross-origin
   isolation headers. Verify that the hub RPC stays on loopback.

The app shares the hub's network namespace. If GitOps recreates the Fiber hub,
recreate the LessonFare container so it joins the hub's current namespace.
The stack mounts the database and treasury key from outside the release
directory. The treasury key also has a backup in Vaultwarden.

## CKB payments measured on December 4

Two test host browser nodes sent 500 sequential testnet keysend payments through
the live hub. The payer reported success on all 500 and the tutor's available
balance increased after each payment. Each payment sent 0.01 CKB and paid a
2% forwarding fee of 0.0002 CKB. The median took 290 ms and the 95th percentile
took 315 ms, measured from payment request to browser confirmation.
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
[Outage observations](evidence/ckb-outages.json)

The original two payment channels stayed open throughout the cuts. The
shared receipt shows 22 confirmed payments, four failed attempts and zero
pending payments. The student spent 0.2244 CKB, including 0.0044 CKB in
forwarding fees.
[Hosted test receipt](https://lessonfare.geiser.cloud/r/5caeaec1-e59f-4801-8f8d-5fbe6a4f8373)

The tutor in the same rehearsal cashed out from its original channel. The
cooperative close committed on-chain and the app displayed its explorer link.
[Rehearsal cash-out](https://pudge.explorer.nervos.org/transaction/0x89181c4db74bc01f029b19bf97233ccbdce9ec4479946e755ff078ce9f680313)
