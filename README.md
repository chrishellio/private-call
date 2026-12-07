# Private Call

An invite-only video room for up to four people, with in-call chat and synchronized YouTube playback. A host creates a room and approves each guest. Guests join from a link without creating an account.

<img width="1440" height="900" alt="call" src="https://github.com/user-attachments/assets/3254cc6e-7038-45c0-a454-ed4dd786f397" />


## Run locally

Requires Node.js 22.12 or later. CI uses Node.js 24.

```sh
npm ci
cp .dev.vars.example .dev.vars
```

Generate a host code with `openssl rand -hex 32` and set it as `HOST_KEY` in `.dev.vars`, then run:

```sh
npm run dev
```

Open [localhost:8787](http://localhost:8787), enter a display name, and enter the code under **Host sign-in**. Start the call, copy the guest link, and open it in a separate browser profile or private window. Enter a guest name and approve the request from the host window. Use headphones or mute one window if both sessions are on the same machine.

Select **Preview devices** to check camera, microphone level, and speaker output before joining. [See the device lobby](docs/lobby.png). Camera and microphone access requires HTTPS or localhost.

## How it works

| Component | Responsibility |
| --- | --- |
| Browser client | Captures media, builds one WebRTC connection per remote participant, handles device changes, and displays chat and call controls. |
| Cloudflare Worker | Checks the room ID and WebSocket origin, then routes the connection to the room's Durable Object. |
| Room Durable Object | Verifies the host code, enforces admission and room limits, relays peer signaling and chat, and broadcasts shared playback state. |
| YouTube iframe | Plays the video independently on each device. The room synchronizes play, pause, and seek. |

Room links contain a random 192-bit identifier in the URL fragment. The client sends the identifier when opening its signaling socket. The Worker carries signaling and chat. Browsers exchange audio and video over a direct WebRTC connection. The room keeps participant and playback state in WebSocket attachments. The app has no call recording or persistent chat history. Connection diagnostics are kept locally in the browser and can be downloaded from the lobby.

The room is capped at four participants because each browser sends a copy of its media to every other peer. Outgoing video prefers 4K by default and falls back to a mode the camera supports. Choose the 1080p profile for lower latency. Shared playback depends on YouTube allowing embedding and on the browser's autoplay policy.

## Test locally

Run `npm test` for the fast tests of host authentication, guest admission, capacity, signaling, shared playback state, and YouTube URL parsing.

Run `npm run lint` to check for undefined names, unused variables, and accidental switch fallthrough.

Install the test browser once after `npm ci`, then use `npm run verify` after changes:

```sh
npx playwright install chromium
npm run verify
```

The full check runs syntax checks, unit tests, Playwright, and a Wrangler deployment dry run. It requires at least 90% line, branch, function, and statement coverage in each application JavaScript module. The browser tests start an isolated local Worker on port 8790 and cover device preview, mobile layout, host authentication, guest admission, WebRTC video, chat, hang-up, and shared playback controls. They use simulated camera and microphone input and a stubbed YouTube player, so they run without real devices, a Cloudflare account, or live YouTube playback. GitHub Actions runs the same checks.

Run `npm run test:coverage` for the combined V8 coverage report without the build. Open `coverage/index.html` to inspect uncovered code. Use `npm run test:e2e -- --headed` to watch the browser tests. Playwright writes screenshots and traces for failed tests to `test-results/`.

## Dependency updates

Use `npm outdated --depth=0` to review direct dependencies. Update related packages in a dedicated change, review both `package.json` and `package-lock.json`, then run `npm ci`, `npm run lint`, and `npm run verify`. If Playwright changes, install its matching Chromium build with `npx playwright install chromium` before verification.

## Deploy

For a live instance, sign in with `npx wrangler login`, select your Cloudflare account if prompted, configure the secret with `npx wrangler secret put HOST_KEY`, and run `npm run deploy`. Use a separate, randomly generated code for the deployed instance.


### Recover dropped calls

The app can resume its connection to the call service after a brief interruption. If the audio and video connection drops, the app keeps retrying the direct WebRTC connection in the background, even after the status reports that video is unavailable. Audio and video can resume once the devices are online and their networks allow a direct connection.

To test recovery on Cloudflare, open the deployed HTTPS call link on a laptop and a phone. Keep the laptop on Wi-Fi and make sure the phone has cellular data enabled. Start the call with both devices on Wi-Fi, then turn off Wi-Fi on the phone and leave it off. Check whether audio and video resume in both directions without either participant rejoining.
