import { HOST_KEY, callStatus, connectPeers, expect, mockSignaling, mockYouTube, movePointer, requestAdmission, shareVideo, simulateDevices, startCall, test } from "./fixtures.mjs";

test("previews devices on a narrow screen and rejects an incorrect host code", async ({ peers: { host, guest } }) => {
  await guest.goto("/");
  await expect(guest.getByRole("heading", { name: "Start a private call" })).toBeVisible();
  await expect(guest.locator("#quality")).toHaveValue("4k");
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

test("switches preview and call devices, restores failed settings, and forgets the host code", async ({ peers: { host, guest, checkpoint } }) => {
  await simulateDevices(host);
  await host.goto("/");
  await host.getByRole("button", { name: "Preview devices" }).click();
  await expect(host.getByRole("button", { name: "Stop preview" })).toBeVisible();
  await host.locator("#audio").selectOption("test-mic");
  await expect(host.locator("#audio")).toBeEnabled();
  await host.locator("#speaker").selectOption("test-speaker");
  await expect(host.locator("#speaker")).toBeEnabled();
  await host.getByRole("button", { name: "Test speakers" }).click();
  await expect.poll(() => host.locator("#speaker-tone").evaluate(tone => tone.sinkId)).toBe("test-speaker");
  await host.evaluate(() => { window.captureError = "NotReadableError"; });
  await host.locator("#video").selectOption("test-camera");
  await expect(host.locator("#notice")).toContainText("another app is using it");
  await host.evaluate(() => { window.captureError = undefined; });

  await host.getByLabel("Display name").fill("Alex");
  await host.getByRole("button", { name: "Host sign-in" }).click();
  await host.getByLabel("Host code").fill(HOST_KEY);
  await host.getByLabel("Remember on this browser").check();
  await host.getByRole("button", { name: "Start call" }).click();
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await requestAdmission(guest, host.url());
  await host.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(callStatus(host)).toHaveText("2 people in the call");

  await host.getByRole("button", { name: "Choose camera" }).click();
  await host.evaluate(() => {
    const trigger = document.querySelector('[popovertarget="video-settings"]');
    const original = trigger.getBoundingClientRect.bind(trigger);
    trigger.getBoundingClientRect = () => {
      const bounds = original();
      return new DOMRect(bounds.x, 0, bounds.width, bounds.height);
    };
    window.dispatchEvent(new Event("resize"));
  });
  await expect(host.locator("#video-settings")).toHaveAttribute("data-side", "bottom");
  await host.locator("#video").selectOption("test-camera");
  await expect(host.locator("#video")).toBeEnabled();
  await host.locator("#quality").selectOption("low");
  await expect(host.locator("#quality")).toBeEnabled();
  await host.evaluate(() => { window.captureError = "NotFoundError"; });
  await host.locator("#video").selectOption("");
  await expect(host.locator("#notice")).toContainText("System default");
  await host.keyboard.press("Escape");

  await host.getByRole("button", { name: "Choose speaker" }).click();
  await host.evaluate(() => { window.speakerError = true; });
  await host.locator("#speaker").selectOption("");
  await expect(host.locator("#notice")).toContainText("Couldn’t switch speakers");
  await host.keyboard.press("Escape");
  await host.getByRole("button", { name: "Hang up" }).click();

  await host.getByRole("button", { name: "Host access saved" }).click();
  await host.getByRole("button", { name: "Forget saved code" }).click();
  await expect(host.getByText("Host access removed from this browser.")).toBeVisible();
  await checkpoint();
  await host.reload();
  await expect(host.getByRole("button", { name: "Host sign-in" })).toBeVisible();
});

test("reports capture denial and supports fullscreen fallback and dragging the self tile", async ({ peers: { host, guest, checkpoint } }) => {
  await simulateDevices(host);
  await host.goto("/");
  await host.evaluate(() => { window.captureError = "NotAllowedError"; });
  await host.getByRole("button", { name: "Preview devices" }).click();
  await expect(host.locator("#notice")).toContainText("Allow camera or microphone access");
  await checkpoint();
  await guest.addInitScript(() => {
    HTMLElement.prototype.requestFullscreen = () => Promise.reject(new Error("Fullscreen unavailable"));
  });
  await connectPeers(host, guest);
  await guest.getByRole("button", { name: "Enter fullscreen" }).click();
  await expect(guest.locator("#video-stage")).toHaveAttribute("data-expanded", "");
  const self = guest.locator(".participant-local");
  await movePointer(self.locator("video"), -35, -51);
  expect(await self.evaluate(tile => tile.style.left)).toMatch(/px$/);
  await guest.keyboard.press("Escape");
  await expect(guest.locator("#video-stage")).not.toHaveAttribute("data-expanded", "");
  expect(await self.evaluate(tile => tile.style.left)).toBe("");
});

test("handles denied devices, signaling startup errors and local form validation", async ({ peers: { host, guest, checkpoint } }) => {
  await host.clock.install();
  await host.addInitScript(() => {
    const Socket = window.WebSocket;
    window.WebSocket = class extends Socket {
      constructor(url) {
        if (window.blockSignal) throw new Error("No signaling service");
        super(url);
      }
    };
  });
  await host.goto("/");
  await host.getByLabel("Display name").fill("   ");
  await host.getByRole("button", { name: "Start call" }).click();
  await expect.poll(() => host.getByLabel("Display name").evaluate(input => input.validationMessage)).toContain("Enter a display name");
  await host.getByLabel("Display name").fill("Alex");
  await host.getByRole("button", { name: "Start call" }).click();
  await expect(host.getByText("Enter the host code to start a call.")).toBeVisible();
  await host.getByLabel("Host code").fill(HOST_KEY);

  await host.evaluate(() => {
    window.blockSignal = true;
    window.capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error("Device crashed"));
  });
  await host.getByRole("button", { name: "Start call" }).click();
  await expect(callStatus(host)).toContainText("Try another device");
  await host.evaluate(() => { navigator.mediaDevices.getUserMedia = window.capture; });
  await host.getByRole("button", { name: "Start call" }).click();
  await expect(callStatus(host)).toHaveText("Could not start the call. Try again.");

  await checkpoint();
  await guest.addInitScript(() => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
    HTMLMediaElement.prototype.setSinkId = undefined;
    window.AudioContext = undefined;
    Storage.prototype.getItem = Storage.prototype.setItem = Storage.prototype.removeItem = () => {
      throw new Error("Storage is blocked");
    };
  });
  await guest.goto("/");
  await expect(guest.locator("#speaker")).toContainText("Use system sound settings");
  await guest.getByRole("button", { name: "Preview devices" }).click();
  await expect(guest.locator("#notice")).toContainText("Open this call over HTTPS or localhost");
  await guest.evaluate(() => {
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  });
  await guest.getByRole("button", { name: "Preview devices" }).click();
  await expect(guest.locator("#notice")).toContainText("This browser does not support camera and microphone access");
});

test("handles a missing saved output and failed camera constraints without losing the call", async ({ peers: { host, guest, checkpoint } }) => {
  await simulateDevices(host);
  await host.addInitScript(() => {
    const apply = MediaStreamTrack.prototype.applyConstraints;
    MediaStreamTrack.prototype.applyConstraints = function (constraints) {
      if (this.kind === "video" && window.rejectConstraints) {
        return Promise.reject(new DOMException("Test constraint rejection", window.rejectConstraints));
      }
      return apply.call(this, constraints);
    };
  });
  await host.goto("/");
  await host.evaluate(() => {
    document.getElementById("remote").testSink = "missing-speaker";
    window.rejectConstraints = "OverconstrainedError";
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: "audioinput", deviceId: "test-mic", label: "" },
      { kind: "videoinput", deviceId: "test-camera", label: "" },
      { kind: "audiooutput", deviceId: "test-speaker", label: "" },
    ];
  });
  await host.getByRole("button", { name: "Preview devices" }).click();
  await expect(host.getByRole("button", { name: "Stop preview" })).toBeVisible();
  await expect(host.locator("#speaker")).toContainText("Previous speaker (unavailable)");
  await host.evaluate(() => { window.speakerError = true; });
  await host.getByRole("button", { name: "Test speakers" }).click();
  await expect(host.locator("#notice")).toContainText("Couldn’t play the test tone");
  await checkpoint();

  await mockYouTube(host);
  await mockYouTube(guest);
  await connectPeers(host, guest);
  await host.evaluate(() => { window.rejectConstraints = "NotReadableError"; });
  await shareVideo(host);
  await expect(host.locator("#notice")).toContainText("Couldn’t limit the camera");
  await host.getByRole("button", { name: "Stop watching" }).click();
  await expect(host.locator("#notice")).toContainText("Couldn’t restore the selected camera quality");
  await host.getByRole("button", { name: "Choose camera" }).click();
  await host.locator("#quality").selectOption("low");
  await expect(host.locator("#notice")).toContainText("Couldn’t change video quality");
  await expect(callStatus(host)).toHaveText("2 people in the call");
});

test("keeps camera selection usable in watch mode and falls back to byte audio samples", async ({ peers: { host, guest } }) => {
  await simulateDevices(host);
  await host.clock.install();
  await host.addInitScript(() => {
    AnalyserNode.prototype.getFloatTimeDomainData = undefined;
    const contextState = Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, "state").get;
    Object.defineProperty(BaseAudioContext.prototype, "state", {
      get() { return window.pauseMeter ? "suspended" : contextState.call(this); },
    });
    const capabilities = MediaStreamTrack.prototype.getCapabilities;
    MediaStreamTrack.prototype.getCapabilities = function () {
      const result = capabilities.call(this);
      delete result.resizeMode;
      return result;
    };
  });
  await mockYouTube(host);
  await mockYouTube(guest);
  await host.goto("/");
  await host.getByRole("button", { name: "Preview devices" }).click();
  await expect(host.getByRole("meter", { name: "Microphone level" })).toBeVisible();
  await host.evaluate(() => { window.pauseMeter = true; });
  await host.clock.runFor(100);
  await expect(host.locator("#mic-reading")).toHaveText("Paused");

  await host.getByLabel("Display name").fill("Alex");
  await host.getByRole("button", { name: "Host sign-in" }).click();
  await host.getByLabel("Host code").fill(HOST_KEY);
  await host.getByRole("button", { name: "Start call" }).click();
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await requestAdmission(guest, host.url());
  await host.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(callStatus(host)).toHaveText("2 people in the call");
  await shareVideo(host);

  await host.getByRole("button", { name: "Choose camera" }).click();
  await host.locator("#quality").selectOption("low");
  await expect(host.locator("#quality")).toBeEnabled();
  await host.locator("#video").selectOption("test-camera");
  await expect(host.locator("#video")).toBeEnabled();
  await host.clock.runFor(3700);
  await expect(host.locator("#video-settings")).toBeVisible();
  await host.locator("#video").press("Escape");
  await host.getByRole("button", { name: "Stop watching" }).click();
  await expect(host.locator("#watch-panel")).toBeHidden();
});

test("rolls back a camera change when a participant rejects the replacement track", async ({ peers: { host } }) => {
  await simulateDevices(host);
  const signal = await mockSignaling(host);
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  signal.send({ type: "participant-joined", from: "first" });
  signal.send({ type: "participant-joined", from: "second" });
  await expect(host.locator(".participant-remote")).toHaveCount(2);
  await host.evaluate(() => {
    const [first, second] = window.testPeers.map(peer => peer.getSenders().find(sender => sender.track.kind === "video"));
    const original = first.track;
    window.replacement = { original, updates: [] };
    first.replaceTrack = async track => { window.replacement.updates.push(track); };
    second.replaceTrack = async () => { throw new Error("Cannot replace camera"); };
  });
  await host.getByRole("button", { name: "Choose camera" }).click();
  await host.locator("#video").selectOption("test-camera");
  await expect(host.locator("#notice")).toContainText("Try another device");
  await expect(host.locator("#video")).toHaveValue("");
  const rolledBack = await host.evaluate(() => {
    const { original, updates: [replacement, rollback] } = window.replacement;
    return rollback === original && replacement.readyState === "ended";
  });
  expect(rolledBack).toBe(true);
});

test("disposes a replacement camera delivered after hang-up", async ({ peers: { host } }) => {
  await simulateDevices(host);
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await host.evaluate(() => {
    const capture = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = async constraints => {
      const stream = await capture(constraints);
      window.pendingCamera = stream.getVideoTracks()[0];
      return new Promise(resolve => { window.releaseCamera = () => resolve(stream); });
    };
  });
  await host.getByRole("button", { name: "Choose camera" }).click();
  await host.locator("#video").selectOption("test-camera");
  await expect.poll(() => host.evaluate(() => Boolean(window.releaseCamera))).toBe(true);
  await host.keyboard.press("Escape");
  await host.getByRole("button", { name: "Hang up" }).click();
  await host.evaluate(() => window.releaseCamera());
  await expect.poll(() => host.evaluate(() => window.pendingCamera.readyState)).toBe("ended");
  await expect(host.getByRole("heading", { name: "Start a private call" })).toBeVisible();
});
