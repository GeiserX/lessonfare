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

## Run the checks

- `bun run check` checks types and runs the heartbeat tests.
- `bun tests/live.ts` opens two Chrome contexts on the hosted site. Both
  contexts use virtual passkeys and synthetic camera and microphone input.
- `bun run test:outages` runs two browser nodes through the testnet hub. It needs
  SSH access to the hub host. It requests testnet CKB for the two test wallets.
