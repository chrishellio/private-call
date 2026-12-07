import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { expect, test as base } from "@playwright/test";
import { collectCoverage } from "./coverage.mjs";

export { expect };

export const { HOST_KEY } = parseEnv(readFileSync(new URL("./worker.vars", import.meta.url), "utf8"));

export const test = base.extend({
  guestTouch: [false, { option: true }],
  peers: async ({ browser, baseURL, guestTouch }, use) => {
    const hostContext = await browser.newContext({ baseURL, permissions: ["camera", "microphone"] });
    const guestContext = await browser.newContext({
      baseURL,
      permissions: ["camera", "microphone"],
      viewport: { width: 390, height: 844 },
      hasTouch: guestTouch,
    });
    const errors = [];
    try {
      for (const context of [hostContext, guestContext]) {
        // Both peers run on one machine. Use host ICE candidates so STUN availability cannot affect the test.
        await context.addInitScript(() => {
          const PeerConnection = window.RTCPeerConnection;
          window.testPeers = [];
          window.RTCPeerConnection = class extends PeerConnection {
            constructor(config) {
              super({ ...config, iceServers: [] });
              window.testPeers.push(this);
            }

            setConfiguration(config) {
              this.requestedIceServers = config.iceServers;
              super.setConfiguration({ ...config, iceServers: [] });
            }
          };
        });
      }
      // Verify the exact text the app copies without touching the system clipboard.
      await hostContext.addInitScript(() => {
        let copiedText = "";
        Object.defineProperty(navigator, "clipboard", {
          value: {
            async writeText(text) { copiedText = text; },
            async readText() { return copiedText; },
          },
        });
      });
      const host = await hostContext.newPage();
      const guest = await guestContext.newPage();
      for (const page of [host, guest]) page.on("pageerror", error => errors.push(error.message));
      let saveCoverage = await collectCoverage([host, guest], baseURL);
      const checkpoint = async () => {
        await saveCoverage();
        saveCoverage = await collectCoverage([host, guest], baseURL);
      };
      try {
        await use({ host, guest, checkpoint });
        expect(errors).toEqual([]);
      } finally {
        await saveCoverage();
      }
    } finally {
      await Promise.all([hostContext.close(), guestContext.close()]);
    }
  },
});

export function callStatus(page) {
  return page.locator("#status");
}

export async function startCall(host, hostCode = HOST_KEY) {
  await host.goto("/");
  await host.getByLabel("Display name").fill("Alex");
  await host.getByRole("button", { name: "Host sign-in" }).click();
  await host.getByLabel("Host code").fill(hostCode);
  await host.getByRole("button", { name: "Start call" }).click();
}

export async function requestAdmission(guest, link) {
  await guest.goto(link);
  await guest.getByLabel("Display name").fill("Morgan");
  await guest.getByRole("button", { name: "Join call" }).click();
  await expect(callStatus(guest)).toHaveText("Waiting for the host to admit you…");
}

export async function mockYouTube(page, { fail = false, stall = false } = {}) {
  await page.route("https://www.youtube.com/embed/**", route => route.fulfill({
    contentType: "text/html",
    body: "<!doctype html><title>Test embed</title>",
  }));
  await page.route("https://www.youtube.com/iframe_api", route => route.fulfill({
    contentType: "application/javascript",
    body: `
      window.YT = {
        PlayerState: { PLAYING: 1, PAUSED: 2, ENDED: 0 },
        Player: class {
          position = 0;
          state = 2;
          rate = 1;

          constructor(frame, { events }) {
            this.events = events;
            window.testPlayer = this;
            queueMicrotask(() => ${fail ? "events.onError({ data: 101 })" : stall ? "undefined" : "events.onReady()"});
          }

          getDuration() { return 120; }
          getCurrentTime() { return this.position; }
          getPlayerState() { return this.state; }
          getAvailablePlaybackRates() { return [0.5, 1, 1.5, 2]; }
          getPlaybackRate() { return this.rate; }
          setPlaybackRate(rate) { this.rate = rate; }
          seekTo(position) { this.position = position; }
          setVolume(volume) { this.volume = volume; }
          mute() { this.muted = true; }
          unMute() { this.muted = false; }
          playVideo() { this.changeState(1); }
          pauseVideo() { this.changeState(2); }
          destroy() {}

          changeState(state) {
            this.state = state;
            queueMicrotask(() => this.events.onStateChange({ data: state }));
          }
        },
      };
      window.onYouTubeIframeAPIReady();
    `,
  }));
}

export async function connectPeers(host, guest) {
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await requestAdmission(guest, host.url());
  await host.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(callStatus(guest)).toHaveText("2 people in the call");
  await expect(callStatus(host)).toHaveText("2 people in the call");
}

export async function drag(page, handle, dx, dy) {
  const box = await handle.boundingBox();
  expect(box).toBeTruthy();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 4 });
  await page.mouse.up();
}

export async function movePointer(handle, dx, dy, end = "pointerup") {
  await handle.evaluate((element, { dx, dy, end }) => {
    const bounds = element.getBoundingClientRect();
    const x = bounds.left + bounds.width / 2;
    const y = bounds.top + bounds.height / 2;
    const pointer = { pointerId: 1, isPrimary: true, button: 0, bubbles: true };
    const capture = element.closest(".participant");
    const previousTileCapture = capture.setPointerCapture;
    const previousHandleCapture = element.setPointerCapture;
    try {
      capture.setPointerCapture = element.setPointerCapture = () => {};
      element.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: x, clientY: y }));
      element.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: x + dx, clientY: y + dy }));
      element.dispatchEvent(new PointerEvent(end, pointer));
    } finally {
      capture.setPointerCapture = previousTileCapture;
      element.setPointerCapture = previousHandleCapture;
    }
  }, { dx, dy, end });
}

export async function shareVideo(page) {
  await page.getByRole("button", { name: "Watch YouTube" }).click();
  await page.getByLabel("YouTube video link").fill("https://youtu.be/M7lc1UVf-VE");
  await page.getByRole("button", { name: "Share video" }).click();
  await expect(page.locator("#watch-play")).toBeEnabled();
}

export async function simulateDevices(page) {
  await page.addInitScript(() => {
    const media = navigator.mediaDevices;
    const capture = media.getUserMedia.bind(media);
    media.enumerateDevices = async () => [
      { kind: "audioinput", deviceId: "test-mic", label: "Test microphone" },
      { kind: "videoinput", deviceId: "test-camera", label: "Test camera" },
      { kind: "audiooutput", deviceId: "test-speaker", label: "Test speaker" },
    ];
    media.getUserMedia = async constraints => {
      if (window.captureError) throw new DOMException("Test capture failure", window.captureError);
      return capture(Object.fromEntries(Object.keys(constraints).map(kind => [kind, true])));
    };
    Object.defineProperty(HTMLMediaElement.prototype, "sinkId", { get() { return this.testSink ?? ""; } });
    HTMLMediaElement.prototype.setSinkId = async function (id) {
      if (window.speakerError) throw new Error("Test speaker failure");
      this.testSink = id;
    };
  });
}

export async function mockSignaling(page, respondToHello = true) {
  let socket;
  const sent = [];
  await page.routeWebSocket(/\/signal\?room=/, route => {
    socket = route;
    route.onMessage(raw => {
      const message = JSON.parse(raw);
      sent.push(message);
      if (message.type === "hello" && respondToHello) {
        socket.send(JSON.stringify({ type: "admitted", host: Boolean(message.hostKey) }));
      }
    });
  });
  return {
    sent,
    send(message) { socket.send(JSON.stringify(message)); },
    close(code) { return socket.close({ code }); },
  };
}

export async function changePeerState(page, state) {
  await page.evaluate(state => {
    const peer = window.testPeers[0];
    Object.defineProperty(peer, "connectionState", { configurable: true, value: state });
    peer.dispatchEvent(new Event("connectionstatechange"));
  }, state);
}
