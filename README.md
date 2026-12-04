# LessonFare

LessonFare is for independent tutors who teach one-to-one video lessons. Tutors
share a lesson link. Students pay by the minute and the bill pauses if the call
pauses.

The [testnet preview](https://lessonfare.geiser.cloud/) is under construction.

## Run locally

Install Bun and a recent Node.js release. Run `bun install --frozen-lockfile`,
`bun run build`, and `bun run start`. Open `http://localhost:8786`.

Use `bun run check` to verify the code. Fiber JS is pinned to 0.10.1. The
passkey SDK is pinned to 0.3.3.
