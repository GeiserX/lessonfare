# LessonFare

Teach a live lesson from a link. Every five seconds, the student pays the
tutor over Fiber Network. Billing pauses when the call drops or the tutor
takes a break. Both people get the same receipt.

[Open LessonFare](https://lessonfare.geiser.cloud/)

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
[Teach on Cambly](https://tutorlanding.cambly.com/)

The first pilot starts with paid Fiber office hours in the CKB community.
It then recruits tutors through English-teaching groups and referrals.
Pilot measures include tutors who teach three or more paid lessons a week,
repeat lessons per student and calls that resume after a drop.

## Roadmap

1. RUSD on testnet, then USDI on mainnet when liquidity and channel
   monitoring are ready.
2. Booking deposits, calendar links and payment on-ramps.
3. Mobile apps and group lessons.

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
