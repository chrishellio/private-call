import { callStatus, connectPeers, expect, mockSignaling, mockYouTube, movePointer, requestAdmission, shareVideo, startCall, test } from "./fixtures.mjs";

test("caps camera bitrate while watching and hides fullscreen tile controls after inactivity", async ({ peers: { host, guest } }) => {
  await host.clock.install();
  await mockYouTube(host);
  await mockYouTube(guest);
  await connectPeers(host, guest);
  const bitrate = () => host.evaluate(() => window.testPeers[0].getSenders()
    .find(sender => sender.track?.kind === "video").getParameters().encodings[0].maxBitrate);
  await expect.poll(bitrate).toBeGreaterThan(1_500_000);
  const normalBitrate = await bitrate();
  await shareVideo(host);
  await expect.poll(bitrate).toBe(1_500_000);

  const stage = host.locator("#video-stage");
  const tile = stage.locator(".participant-remote");
  const minimize = tile.locator(".watch-tile-toggle");
  const resize = tile.locator(".watch-tile-resize");
  await expect(minimize).toBeVisible();
  await expect(resize).toBeVisible();
  await host.clock.fastForward(3800);
  await expect(minimize).toBeHidden();
  await expect(resize).toBeHidden();
  await tile.dispatchEvent("pointermove");
  await expect(minimize).toBeVisible();
  await expect(resize).toBeVisible();

  await host.keyboard.press("Tab");
  await minimize.focus();
  await host.clock.fastForward(3800);
  await expect(minimize).toBeVisible();
  await minimize.blur();
  await stage.dispatchEvent("pointerdown");
  await host.getByRole("button", { name: "Stop watching" }).click();
  await expect.poll(bitrate).toBe(normalBitrate);
});

test("resumes a shared video and chat after a temporary signaling outage", async ({ peers: { host, guest } }) => {
  await host.addInitScript(() => {
    const Socket = window.WebSocket;
    window.WebSocket = class extends Socket {
      constructor(...args) {
        super(...args);
        window.callSocket = this;
      }
    };
  });
  let attempts = 0;
  await host.routeWebSocket(/\/signal\?.*resume=1/, socket => {
    if (++attempts === 1) return socket.close({ code: 1013 });
    socket.connectToServer();
  });
  await mockYouTube(host);
  await mockYouTube(guest);
  await connectPeers(host, guest);
  await shareVideo(host);
  await host.getByRole("button", { name: "Exit fullscreen" }).click();
  await host.locator("#watch-play").click();
  await expect(guest.locator("#watch-play")).toHaveAccessibleName("Pause video for everyone");
  for (const page of [host, guest]) {
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await page.evaluate(() => {
      window.originalPlayer = window.testPlayer;
      window.originalStream = document.querySelector("#local").srcObject;
    });
  }
  const message = host.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("Before the outage");
  await host.getByRole("button", { name: "Send message" }).click();
  await expect(guest.getByRole("log")).toContainText("Before the outage");
  await message.fill("Draft during the outage");
  await host.evaluate(() => window.callSocket.close(4000));
  await expect(callStatus(host)).toContainText("Call connection interrupted");
  await expect(message).toBeDisabled();
  await expect(guest.locator("#watch-play")).toHaveAccessibleName("Pause video for everyone");
  for (const page of [host, guest]) {
    await expect(callStatus(page)).toHaveText("2 people in the call");
    await expect(page.getByRole("log")).toContainText("Before the outage");
    expect(await page.evaluate(() => window.originalPlayer === window.testPlayer &&
      window.originalStream === document.querySelector("#local").srcObject)).toBe(true);
  }
  expect(attempts).toBe(2);
  await expect(message).toHaveValue("Draft during the outage");
  await host.getByRole("button", { name: "Send message" }).click();
  await expect(guest.getByRole("log")).toContainText("Draft during the outage");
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

test("shares seek without YouTube settings controls and preserves resized camera tiles", async ({ peers: { host, guest } }) => {
  await mockYouTube(host);
  await mockYouTube(guest);
  await connectPeers(host, guest);

  await host.getByRole("button", { name: "Watch YouTube" }).click();
  await host.getByLabel("YouTube video link").fill("https://example.com/video");
  await host.getByRole("button", { name: "Share video" }).click();
  await expect(host.getByRole("dialog")).toBeVisible();
  await host.getByRole("button", { name: "Cancel" }).click();

  await shareVideo(host);
  await expect(guest.locator("#watch-play")).toBeEnabled();
  for (const page of [host, guest]) {
    await expect(page.locator("#watch-player iframe")).toHaveAttribute("src", /[?&]controls=0(?:&|$)/);
    await expect(page.locator(".watch-controls").getByRole("button", { name: "Quality", exact: true })).toHaveCount(0);
    await expect(page.locator("#watch-surface")).toBeVisible();
    await expect.poll(() => page.locator("#video-stage").evaluate(stage => {
      const bar = stage.querySelector(".call-bar").getBoundingClientRect();
      const playback = stage.querySelector(".watch-controls").getBoundingClientRect();
      return bar.top - playback.bottom;
    })).toBeGreaterThanOrEqual(12);
  }
  const seek = host.getByRole("slider", { name: "Seek for everyone" });
  await seek.fill("28");
  await expect(guest.locator("#watch-seek-notice")).toContainText("Alex jumped to 0:28");

  const volume = host.getByRole("slider", { name: "YouTube volume" });
  const muteVideo = host.locator(".watch-controls").getByRole("button", { name: "Mute video", exact: true });
  const muteBounds = await muteVideo.boundingBox();
  const volumeBounds = await volume.boundingBox();
  expect(volumeBounds.x).toBeGreaterThanOrEqual(muteBounds.x + muteBounds.width);
  expect(volumeBounds.x - (muteBounds.x + muteBounds.width)).toBeLessThan(12);
  expect(volumeBounds.width).toBeLessThan(80);
  await volume.fill("43");
  await expect.poll(() => host.evaluate(() => window.testPlayer.volume)).toBe(43);
  await muteVideo.click();
  await expect(muteVideo).toHaveAttribute("aria-pressed", "true");
  await expect(volume).toHaveValue("0");
  await expect.poll(() => host.evaluate(() => window.testPlayer.volume)).toBe(0);
  await muteVideo.click();
  await expect(muteVideo).toHaveAttribute("aria-pressed", "false");
  await expect(volume).toHaveValue("43");
  await expect.poll(() => host.evaluate(() => window.testPlayer.volume)).toBe(43);
  expect(await guest.evaluate(() => window.testPlayer.volume)).toBe(100);

  await host.getByRole("button", { name: "Mute incoming sound" }).click();
  expect(await host.evaluate(() => window.testPlayer.muted)).toBe(true);
  await host.getByRole("button", { name: "Unmute incoming sound" }).click();
  expect(await host.evaluate(() => window.testPlayer.muted)).toBe(false);

  await host.locator("#watch-play").click();
  await expect(guest.locator("#watch-play")).toHaveAccessibleName("Pause video for everyone");
  await guest.evaluate(() => window.testPlayer.events.onAutoplayBlocked());
  await expect(guest.locator("#watch-play")).toHaveAccessibleName("Enable video playback here");
  await guest.locator("#watch-play").click();
  await expect(guest.locator("#watch-play")).toHaveAccessibleName("Pause video for everyone");
  await guest.evaluate(() => window.testPlayer.changeState(0));
  await expect(host.locator("#watch-play")).toHaveAccessibleName("Play video for everyone");

  const remote = host.locator(".participant-remote");
  await remote.getByRole("button", { name: "Minimize camera tile" }).click();
  await expect(remote).toHaveAttribute("data-watch-minimized", "");
  await remote.getByRole("button", { name: "Restore camera tile" }).click();
  await movePointer(remote.locator("figcaption .participant-name"), 200, 125);
  await expect(remote).toHaveCSS("left", /px$/);
  for (const tile of [remote, host.locator(".participant-local")]) {
    const handle = tile.getByRole("button", { name: "Resize camera tile" });
    await movePointer(handle, 64, 3);
    await movePointer(handle, 4, 56, "pointercancel");
    expect(await tile.evaluate(element => element.style.width)).toMatch(/px$/);
  }
  await host.getByRole("button", { name: "Exit fullscreen" }).click();
  await expect.poll(() => host.evaluate(() => document.fullscreenElement === null)).toBe(true);
  await host.getByRole("button", { name: "Enter fullscreen" }).click();
  await expect.poll(() => host.evaluate(() => document.fullscreenElement?.id)).toBe("video-stage");
  await host.getByRole("button", { name: "Exit fullscreen" }).click();
  await expect.poll(() => host.evaluate(() => document.fullscreenElement === null)).toBe(true);
  await host.setViewportSize({ width: 900, height: 650 });
  const constrained = await remote.evaluate(tile => {
    const stage = tile.closest("#video-stage");
    const { width, maxWidth } = tile.style;
    try {
      tile.style.maxWidth = "none";
      tile.style.width = `${stage.clientWidth + 100}px`;
      window.dispatchEvent(new Event("resize"));
      return tile.getBoundingClientRect().width <= stage.clientWidth;
    } finally {
      tile.style.width = width;
      tile.style.maxWidth = maxWidth;
      window.dispatchEvent(new Event("resize"));
    }
  });
  expect(constrained).toBe(true);
  await expect(remote).toBeVisible();
  await host.locator("#watch-panel").dispatchEvent("pointerdown");
  await host.getByRole("button", { name: "Stop watching" }).click();
  await expect(guest.getByRole("region", { name: "Watch YouTube together" })).toBeHidden();
});

test("shows YouTube script failure and player timeout, then retries sharing", async ({ peers: { host, guest } }) => {
  await host.clock.install();
  await guest.clock.install();
  await host.route("https://www.youtube.com/iframe_api", route => route.abort());
  await mockYouTube(guest, { stall: true });
  await connectPeers(host, guest);
  await guest.getByRole("button", { name: "Mute incoming sound" }).click();
  await host.getByRole("button", { name: "Watch YouTube" }).click();
  await host.getByLabel("YouTube video link").fill("https://youtu.be/M7lc1UVf-VE");
  await host.getByRole("button", { name: "Share video" }).click();
  await expect(host.locator("#watch-status")).toContainText("YouTube couldn’t load");
  await expect(guest.locator("#watch-player iframe")).toBeAttached();
  await guest.clock.fastForward(12001);
  await expect(guest.locator("#watch-status")).toContainText("too long to load");

  await mockYouTube(host);
  await shareVideo(host);
  await host.clock.runFor(4100);
  await expect(host.locator("#watch-sync-status")).toHaveText("In sync");
  await host.mouse.move(400, 300);
  await host.locator("#watch-panel").dispatchEvent("pointerdown");
  await host.getByRole("button", { name: "Stop watching" }).click();
  await expect(host.locator("#watch-panel")).toBeHidden();
});

test("recovers a failed player locally without restarting shared playback", async ({ peers: { host, guest } }) => {
  await mockYouTube(host);
  await mockYouTube(guest);
  await connectPeers(host, guest);
  await shareVideo(host);
  await expect(guest.locator("#watch-play")).toBeEnabled();
  await host.getByLabel("Seek for everyone").fill("28");
  await expect(guest.locator("#watch-seek-notice")).toContainText("0:28");
  await host.locator("#watch-play").click();
  await expect(guest.locator("#watch-play")).toHaveAccessibleName("Pause video for everyone");

  await guest.evaluate(() => {
    window.failedPlayer = window.testPlayer;
    window.testPlayer.getCurrentTime = () => { throw new Error("Player disconnected"); };
    window.testPlayer.destroy = () => { throw new Error("Player already destroyed"); };
  });
  await expect.poll(() => guest.evaluate(() => window.testPlayer !== window.failedPlayer && window.testPlayer.getPlayerState())).toBe(1);
  expect(await guest.evaluate(() => window.testPlayer.getCurrentTime())).toBeGreaterThanOrEqual(28);
  await guest.evaluate(() => window.failedPlayer.events.onError({ data: 101 }));
  await expect(guest.locator("#watch-play")).toBeEnabled();
  await expect(host.locator("#watch-play")).toHaveAccessibleName("Pause video for everyone");
  await expect(callStatus(guest)).toHaveText("2 people in the call");

  await guest.evaluate(() => window.testPlayer.events.onError({ data: 5 }));
  const retry = guest.getByRole("button", { name: "Retry my player" });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(guest.locator("#watch-play")).toHaveAccessibleName("Pause video for everyone");
  await expect(guest.locator("#watch-play")).toBeEnabled();
});

test("lets buffering settle before restarting a stuck player", async ({ peers: { host } }) => {
  await host.clock.install();
  await mockYouTube(host);
  const signal = await mockSignaling(host);
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  const watch = { id: "shared-video", videoId: "M7lc1UVf-VE", position: 15, playing: true, revision: 1 };
  signal.send({ type: "watch-state", watch });
  await expect(host.locator("#watch-play")).toBeEnabled();
  await host.evaluate(() => {
    window.bufferingPlayer = window.testPlayer;
    window.testPlayer.changeState(3);
    window.testPlayer.seekTo = () => { throw new Error("Unnecessary seek while buffering"); };
  });
  await host.clock.runFor(5000);
  expect(await host.evaluate(() => window.testPlayer === window.bufferingPlayer)).toBe(true);
  await host.clock.runFor(15000);
  await expect.poll(() => host.evaluate(() => window.testPlayer !== window.bufferingPlayer && window.testPlayer.getPlayerState())).toBe(1);
});

test("ignores stale shared playback reports and retries a paused player locally", async ({ peers: { host } }) => {
  await host.clock.install();
  await mockYouTube(host);
  const signal = await mockSignaling(host);
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  const watch = { id: "shared-video", videoId: "M7lc1UVf-VE", position: 0, playing: false, revision: 5 };
  signal.send({ type: "watch-state", watch });
  const play = host.locator("#watch-play");
  await expect(play).toBeEnabled();
  await host.evaluate(() => { window.originalWatchPlayer = window.testPlayer; });
  signal.send({ type: "watch-state" });
  signal.send({ type: "watch-state", watch: { ...watch, position: "invalid", revision: 6 } });
  signal.send({ type: "watch-state", watch: { ...watch, position: 15 } });
  await expect.poll(() => host.evaluate(() => window.testPlayer.position)).toBe(15);
  expect(await host.evaluate(() => window.testPlayer === window.originalWatchPlayer)).toBe(true);
  signal.send({ type: "watch-state", watch });
  await expect.poll(() => host.evaluate(() => window.testPlayer.position)).toBe(0);
  signal.send({ type: "watch-state", watch: { ...watch, position: 60, revision: 4 } });
  expect(await host.evaluate(() => window.testPlayer.position)).toBe(0);
  await host.evaluate(() => window.testPlayer.changeState(1));
  await expect(play).toHaveAttribute("aria-label", "Pause video for everyone");
  signal.send({ type: "watch-state", watch });
  await expect(play).toHaveAttribute("aria-label", "Pause video for everyone");
  await host.clock.fastForward(3800);
  signal.send({ type: "watch-state", watch });
  await expect(play).toHaveAttribute("aria-label", "Play video for everyone");
  await host.clock.runFor(4100);
  await expect(play).toBeVisible();
  const syncCount = () => signal.sent.filter(message => message.type === "watch-sync").length;
  const pausedCount = syncCount();
  await host.clock.fastForward(10_100);
  expect(syncCount()).toBe(pausedCount);
  await host.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  signal.send({ type: "watch-state", watch: { ...watch, playing: true, revision: 6 } });
  await expect(play).toHaveAttribute("aria-label", "Pause video for everyone");
  await host.clock.fastForward(10_100);
  expect(syncCount()).toBe(pausedCount);
  await host.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(syncCount).toBe(pausedCount + 1);
  await host.clock.fastForward(10_100);
  await expect.poll(syncCount).toBe(pausedCount + 2);
  const syncId = signal.sent.findLast(message => message.type === "watch-sync").requestId;
  signal.send({ type: "watch-state", watch: { ...watch, revision: 7 }, requestId: syncId });
  signal.send({ type: "watch-state", watch: null });
  await expect(host.locator("#watch-panel")).toBeHidden();
  await host.evaluate(() => {
    const { events } = window.testPlayer;
    events.onReady();
    events.onAutoplayBlocked();
    events.onError();
  });
  await expect(host.locator("#watch-panel")).toBeHidden();
});
