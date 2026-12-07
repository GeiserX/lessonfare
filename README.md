# LessonFare

Teach a live lesson from a link. Every five seconds, the student pays the
tutor over Fiber Network. Billing pauses when the call drops or the tutor
takes a break. Both people get the same receipt.

[Open LessonFare](https://lessonfare.geiser.cloud/)

[Watch the captioned demo](https://youtu.be/n4iB-uC3Wck)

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

## Local development

Use Bun. The project pins `@nervosnetwork/fiber-js` to 0.10.1 and
`@fiber-pay/sdk` to 0.3.3.

```sh
bun install --frozen-lockfile
bun run check
bun run build
bun run start
```

The app listens on `http://localhost:8786`. Local pages work without
treasury funds. Funding and live payments need the Fiber hub and a testnet
treasury. Use `localhost` for browser passkey tests.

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
