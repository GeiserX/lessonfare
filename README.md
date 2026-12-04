# LessonFare

LessonFare is for independent tutors who teach one-to-one video lessons. Tutors
share a lesson link. Students pay by the minute and the bill pauses if the call
pauses.

Open the [testnet preview](https://lessonfare.geiser.cloud/) in desktop Chrome.
Choose **I teach**, create a tutor page with a passkey and set yourself as
available. Open the tutor's link in a separate browser profile to join as a
student. Choose **Get 10 test CKB and request lesson**.

The preview uses real passkeys, browser Fiber nodes, testnet channels and
WebRTC. Demo credit is test CKB and has no cash value. Opening an account can
take a minute while the test network confirms it. Keep both lesson tabs open.

The [payment and call design](docs/fiber.md) explains the hub, the meter and
the receipt. RUSD and mainnet support are planned.

## Run locally

Install Bun and a recent Node.js release. Run `bun install --frozen-lockfile`,
`bun run build`, and `bun run start`. Open `http://localhost:8786`.

Use `bun run check` to verify the code. To provision demo credit, the app also
needs the testnet hub and a funded treasury. The local RPC stays inside the
hub's network namespace.
