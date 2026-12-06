# Private Call

An invite-only video room for up to four people, with in-call chat and synchronized YouTube playback. A host creates a room and approves each guest. Guests join from a link without creating an account.

![Two-person call with cameras off, call controls, and chat open](docs/call.png)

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

Room links contain a random 192-bit identifier in the URL fragment. The client sends the identifier when opening its signaling socket. The Worker carries signaling and chat, while browsers exchange audio and video directly over WebRTC. The room keeps participant and playback state in WebSocket attachments. The app has no call recording or persistent chat history. Connection diagnostics are kept locally in the browser and can be downloaded from the lobby.

The room is capped at four participants because each browser sends a copy of its media to every other peer. The default 1080p profile is intended for lower latency, and 4K is available when supported by the device and connection. ICE uses STUN. Connections that need a TURN relay may fail. Shared playback depends on YouTube allowing embedding and on the browser's autoplay policy.

## Verify and deploy

```sh
npm run check
npm test
npm run build
```

The test suite covers host authentication, guest admission, room capacity, participant removal, message routing, watch state, and YouTube URL parsing. The build runs a Wrangler deployment dry run.

For a live instance, sign in with `npx wrangler login`, select your Cloudflare account if prompted, configure the secret with `npx wrangler secret put HOST_KEY`, and run `npm run deploy`. Use a separate, randomly generated code for the deployed instance.
