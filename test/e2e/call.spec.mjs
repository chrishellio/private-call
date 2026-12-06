import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { expect, test as base } from "@playwright/test";

const { HOST_KEY } = parseEnv(readFileSync(new URL("./worker.vars", import.meta.url), "utf8"));

const test = base.extend({
  peers: async ({ browser, baseURL }, use) => {
    const hostContext = await browser.newContext({ baseURL, permissions: ["camera", "microphone"] });
    const guestContext = await browser.newContext({
      baseURL,
      permissions: ["camera", "microphone"],
      viewport: { width: 390, height: 844 },
    });
    const errors = [];
    try {
      for (const context of [hostContext, guestContext]) {
        // Both peers run on one machine. Use host ICE candidates so STUN availability cannot affect the test.
        await context.addInitScript(() => {
          const PeerConnection = window.RTCPeerConnection;
          window.RTCPeerConnection = class extends PeerConnection {
            constructor(config) {
              super({ ...config, iceServers: [] });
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
      await use({ host, guest });
      expect(errors).toEqual([]);
    } finally {
      await Promise.all([hostContext.close(), guestContext.close()]);
    }
  },
});

function callStatus(page) {
  return page.locator("#status");
}

async function startCall(host, hostCode = HOST_KEY) {
  await host.goto("/");
  await host.getByLabel("Display name").fill("Alex");
  await host.getByRole("button", { name: "Host sign-in" }).click();
  await host.getByLabel("Host code").fill(hostCode);
  await host.getByRole("button", { name: "Start call" }).click();
}

async function requestAdmission(guest, link) {
  await guest.goto(link);
  await guest.getByLabel("Display name").fill("Morgan");
  await guest.getByRole("button", { name: "Join call" }).click();
  await expect(callStatus(guest)).toHaveText("Waiting for the host to admit you…");
}

async function mockYouTube(page, { fail = false } = {}) {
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

          constructor(frame, { events }) {
            this.events = events;
            queueMicrotask(() => ${fail ? "events.onError({ data: 101 })" : "events.onReady()"});
          }

          getDuration() { return 120; }
          getCurrentTime() { return this.position; }
          getPlayerState() { return this.state; }
          seekTo(position) { this.position = position; }
          setVolume() {}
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

test("previews devices on a narrow screen and rejects an incorrect host code", async ({ peers: { host, guest } }) => {
  await guest.goto("/");
  await expect(guest.getByRole("heading", { name: "Start a private call" })).toBeVisible();
  const layout = await guest.evaluate(() => {
    const bounds = selector => document.querySelector(selector).getBoundingClientRect();
    return {
      fits: document.documentElement.scrollWidth === window.innerWidth,
      lobbyBelowHeader: bounds("#join-form").top >= bounds(".topbar").bottom,
      devicesBelowPreview: bounds(".device-panel").top >= bounds(".video-tiles").bottom,
    };
  });
  expect(layout).toEqual({ fits: true, lobbyBelowHeader: true, devicesBelowPreview: true });

  await guest.getByRole("button", { name: "Preview devices" }).click();
  await expect(guest.locator("#local")).toHaveAttribute("data-ready", "");
  await expect(guest.locator("#local")).toBeVisible();
  await expect(guest.getByRole("meter", { name: "Microphone level" })).toBeVisible();
  await guest.getByRole("button", { name: "Stop preview" }).click();
  await expect(guest.locator("#local")).not.toHaveAttribute("data-ready", "");
  await expect(guest.getByRole("meter")).toBeHidden();

  await startCall(host, "incorrect-code");
  await expect(callStatus(host)).toHaveText("Host code not accepted. Try again.");
  await expect(host.getByRole("button", { name: "Start call" })).toBeEnabled();
});

test("copies an invite, admits a guest, exchanges video and chat, and keeps the invite on hang-up", async ({ peers: { host, guest } }) => {
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await host.getByRole("button", { name: "Copy guest link" }).click();
  await expect(host.getByText("Link copied", { exact: true })).toBeVisible();
  const link = await host.evaluate(() => navigator.clipboard.readText());
  expect(link).toBe(host.url());
  await requestAdmission(guest, link);
  await expect(guest.getByRole("button", { name: "Copy guest link" })).toBeHidden();

  await host.getByRole("button", { name: "Allow", exact: true }).click();
  for (const page of [host, guest]) {
    await expect(callStatus(page)).toHaveText("2 people in the call");
    await expect(page.locator(".participant-remote video")).toHaveAttribute("data-ready", "");
  }

  await host.getByRole("button", { name: "Mute", exact: true }).click();
  await expect(guest.locator(".participant-remote").getByRole("img", { name: "Microphone muted" })).toBeVisible();
  await host.getByRole("button", { name: "Camera off", exact: true }).click();
  await expect(guest.locator(".participant-remote video")).toHaveAttribute("data-camera-off", "");

  for (const page of [host, guest]) {
    await page.getByRole("button", { name: "Chat", exact: true }).click();
  }
  await host.getByRole("textbox", { name: "Message", exact: true }).fill("Hello from the host");
  await host.getByRole("button", { name: "Send message" }).click();
  await expect(guest.getByRole("log")).toContainText("Hello from the host");

  await guest.getByRole("button", { name: "Hang up" }).click();
  await expect(guest).toHaveURL(link);
  await expect(guest.getByRole("heading", { name: "Join a private call" })).toBeVisible();
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await expect(host.locator(".participant-remote")).toHaveCount(0);

  await guest.getByRole("button", { name: "Join call" }).click();
  await expect(callStatus(guest)).toHaveText("Waiting for the host to admit you…");
  await host.getByRole("button", { name: "Decline", exact: true }).click();
  await expect(callStatus(guest)).toHaveText("The host declined your request.");
});

test("shares a video, reports an unavailable player, and clears both players when stopped", async ({ peers: { host, guest } }) => {
  await mockYouTube(host);
  await mockYouTube(guest, { fail: true });
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await requestAdmission(guest, host.url());
  await host.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(callStatus(guest)).toHaveText("2 people in the call");

  await host.getByRole("button", { name: "Watch YouTube" }).click();
  await host.getByLabel("YouTube video link").fill("https://youtu.be/M7lc1UVf-VE");
  await host.getByRole("button", { name: "Share video" }).click();

  const play = host.locator("#watch-play");
  await expect(play).toBeEnabled();
  await expect(guest.getByText("This video can’t play here.", { exact: false })).toBeVisible();
  await play.click();
  await expect(play).toHaveAccessibleName("Pause video for everyone");
  await play.click();
  await expect(play).toHaveAccessibleName("Play video for everyone");
  await expect(guest.getByText("Playback unavailable", { exact: true })).toBeVisible();
  await host.getByRole("button", { name: "Stop watching" }).click();
  for (const page of [host, guest]) {
    await expect(page.getByRole("region", { name: "Watch YouTube together" })).toBeHidden();
  }
});
