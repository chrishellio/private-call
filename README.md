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

Room links contain a random 192-bit identifier in the URL fragment. The client sends the identifier when opening its signaling socket. The Worker carries signaling and chat. Browsers exchange audio and video over WebRTC, directly when possible or through a TURN relay when configured and needed. The room keeps participant and playback state in WebSocket attachments. The app has no call recording or persistent chat history. Connection diagnostics are kept locally in the browser and can be downloaded from the lobby.

The room is capped at four participants because each browser sends a copy of its media to every other peer. The default 1080p profile is intended for lower latency, and 4K is available when supported by the device and connection. Configure TURN on deployments that need to support calls across restrictive networks. Shared playback depends on YouTube allowing embedding and on the browser's autoplay policy.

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

The app automatically tries an ICE restart if the media connection drops and can resume the signaling session after a brief interruption. With no relay configured, it uses direct WebRTC and STUN. If the participants' networks block all direct routes, the call needs a reachable TURN relay.

### Use a self-hosted TURN relay

[coturn](https://github.com/coturn/coturn) is free, open-source TURN server software. You can run it on a server you already operate and avoid a managed TURN service fee. The server still needs a public endpoint and enough bandwidth, which your host or internet provider may charge for.

1. Follow the [coturn configuration guide](https://github.com/coturn/coturn/blob/master/README.turnserver) to set up a publicly reachable relay. Configure its listening and relay ports, set a realm, and use `use-auth-secret` with a random `static-auth-secret`. For clients on restrictive networks, configure TURN over TLS with a valid certificate and expose it on TCP port 443 if available.
2. Run the following in the project directory. For `TURN_URLS`, enter a comma-separated list such as `turn:turn.example.com:3478?transport=udp,turns:turn.example.com:443?transport=tcp`, using only endpoints configured on your relay. For `TURN_SHARED_SECRET`, enter the same value as coturn's `static-auth-secret`.

   ```sh
   npx wrangler secret put TURN_URLS
   npx wrangler secret put TURN_SHARED_SECRET
   npm run deploy
   ```

3. Start a new call across different networks. In Chromium, open `chrome://webrtc-internals` before joining and inspect the selected ICE candidate pair. A candidate of type `relay` confirms the call is using TURN. A direct connection can still win when it is available.

For local testing, add the same settings to `.dev.vars`. The Worker signs one-hour relay credentials for admitted participants. The shared secret stays on the server.

Existing deployments using `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` can still use Cloudflare Realtime TURN. Self-hosted settings take precedence when both are configured. Cloudflare's managed option can incur usage charges. [Cloudflare Realtime pricing](https://developers.cloudflare.com/realtime/sfu/platform/pricing/)
