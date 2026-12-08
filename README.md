# LessonFare

Teach a live lesson from a link. Every five seconds, the student pays the
tutor over Fiber Network. Billing pauses when the call drops or the tutor
takes a break. Both people get the same receipt.

[Open LessonFare](https://lessonfare.geiser.cloud/)

[Watch the captioned demo](https://youtu.be/n4iB-uC3Wck) · [Run it locally](#run-it-locally)

## Try a demo lesson

1. Choose **Try a demo lesson**. Enter a name and continue with a passkey.
2. Check your camera, microphone and speaker while your payment account
   opens. Your first account needs CKB testnet confirmations. Allow two
   to three minutes. Returning students can try the call in under a
   minute.
3. Choose **Get 10 test CKB and request lesson**. The automated demo tutor
   accepts the call. Let a few payments settle, then choose **End lesson**
   and open **Show payments** on the receipt.

To teach a real person, use **I teach** to set your rate and share your link.
Open the tutor and student pages in separate browser profiles to try both
sides yourself. Each profile needs its own passkey.

![A live demo lesson and its payment meter](docs/evidence/hosted/call.png)

[Landing page](docs/evidence/hosted/landing.png) · [Payment account setup](docs/evidence/hosted/account-setup.png) · [Shared receipt](docs/evidence/hosted/receipt.png)

## What the demo runs

The passkeys, WebRTC call, five-second payments, routing fees, shared
receipt and cooperative CKB cash-out all run live. The demo tutor uses
synthetic video and accepts requests automatically. LessonFare funds the
trial in test CKB, which has no cash value.

The browsers hold their payment keys. They use the LessonFare hub to route
payments and CKB testnet to open and close payment channels. The hub charges
a 2% forwarding fee on top of the tutor's rate.

[Architecture, payment sequence and failure modes](docs/fiber.md)

## Audience and business

The first users are independent English-conversation tutors in Nigeria and
the Philippines. They teach adults they already reach through referrals and
WhatsApp. A tutor sends the link, sets a rate and gets paid during the call.

Preply charges 18% to 33% on regular lessons and keeps all of a new student's
trial fee. Cambly pays tutors $0.17 a minute and shows that conversation
practice already sells by the minute. LessonFare charges 2% for the payment
service. Tutors bring their own students and set their own rates.
[Preply commission](https://help.preply.com/en/articles/4171383-preply-commission-model)
[Cambly tutor rates](https://email-proxy.cambly.com/english/tutors)

A minute of a proposed $10-an-hour lesson costs about $0.17. US card fees at
Stripe start at 2.9% plus $0.30. US PayPal Checkout charges 3.49% plus
$0.49 for a domestic USD payment. The fixed fees alone exceed the value
of one minute. In our test, Fiber forwarded each 0.01 CKB payment for
0.0002 CKB with no fixed fee per payment.
[Stripe pricing](https://stripe.com/pricing)
[PayPal merchant fees](https://www.paypal.com/us/business/paypal-business-fees)
[Fiber payment measurements](docs/fiber.md#ckb-payments-measured-on-december-4)

Real payouts depend on a supported route from USDI to local currency.
The pilot will check a stablecoin conversion and a bank withdrawal
through Busha in Nigeria and a Coins.ph withdrawal through InstaPay in
the Philippines. Verification, supported networks and fees affect both
routes. Coins.ph publishes a ₱5 InstaPay withdrawal fee.
[Busha verification](https://support.busha.io/en/articles/2631291-how-do-i-verify-my-identity)
[Coins.ph supported networks](https://support.coins.ph/hc/en-us/articles/6133146885529-What-are-the-supported-networks-per-token-in-Coins-ph)
[Coins.ph InstaPay](https://support.coins.ph/hc/en-us/articles/360000544922-How-can-I-cash-out-through-InstaPay)

## Roadmap

1. January 2027. Run testnet office hours in the CKB community and try RUSD.
2. February 2027. Recruit 10 tutors from one WhatsApp teaching group.
   Measure lessons per week, repeat bookings and outage recovery.
3. Q2 2027. Add USDI on mainnet if watchtower coverage, liquidity and
   local cash-outs pass the pilot checks. Recruit through tutor referrals.
4. Add booking deposits, calendar links and payment on-ramps.
5. Add mobile apps and group lessons.

## Run it locally

You need [Bun](https://bun.sh) 1.3 or later and Chrome, Edge or another
Chromium browser with a passkey (the browser's own, a phone or a security
key). Nothing else needs to be set up.

```sh
git clone https://github.com/GeiserX/lessonfare
cd lessonfare
bun install --frozen-lockfile
bun run local
```

Open http://localhost:8786 and follow **Try a demo lesson** above. Use
`localhost`, not `127.0.0.1`: passkeys reject an IP address.

These parts run on your machine: the web app built from this checkout,
your passkey, the Fiber node in your browser that holds your payment keys
and signs every payment, and the video call.

These parts are not local. `bun run local` names them when it starts:

- **The LessonFare service.** The local server forwards `/api` and
  `/signal` to the hosted service. The service funds new accounts from our
  testnet treasury, matches you with a demo tutor, relays call setup and
  stores receipts. The treasury key and the hub's RPC never leave our
  server, so a local copy cannot open accounts by itself. The service's
  limits per network address still apply to you.
- **The Fiber hub.** Your browser node connects to our public testnet hub
  over WSS. Every payment routes through it to the tutor's node.
- **The demo tutor.** It is automated. It sends synthetic video and
  accepts requests automatically. Its Fiber node runs on our side.
- **The money.** All payments are test CKB on CKB testnet, with no cash
  value. No payment is simulated.

To run your own service instead, set `LESSONFARE_UPSTREAM` to its URL.
`bun run check` runs the type checks and tests. The project pins
`@nervosnetwork/fiber-js` to 0.10.1 and `@fiber-pay/sdk` to 0.3.3.

## Useful tools & discounts

If you want to run your own LessonFare, these pair well with it:

- **[Hostinger VPS](https://www.hostinger.com/vps-hosting?REFERRALCODE=ZETQINFOOMAB)** — a Linux VPS to self-host LessonFare; **up to 20% off** your first 12+ month plan (new customers, code `ZETQINFOOMAB`).
- **[Railway](https://railway.com?referralCode=QfZlHJ)** — run LessonFare as a managed service, with no server to look after; **$20 credit** when you upgrade to a paid plan.
- **[CashPilot](https://github.com/GeiserX/CashPilot)** — another project by the same author: a self-hosted dashboard that puts idle homelab hardware to work.
- More tools and discounts across GeiserX projects: **[geiserx.github.io/referrals](https://geiserx.github.io/referrals/)**.

<sub>Some links above may be affiliate links — if you use them, the author may earn a small commission at no extra cost to you, which helps keep this project maintained. Direct support: [GitHub Sponsors](https://github.com/sponsors/geiserx) · [Buy Me a Coffee](https://www.buymeacoffee.com/geiser).</sub>

## License

LessonFare is available under the GNU Affero General Public License,
version 3 or any later version. See [LICENSE](LICENSE).
