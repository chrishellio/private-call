import { callStatus, connectPeers, expect, mockSignaling, mockYouTube, movePointer, requestAdmission, shareVideo, startCall, test } from "./fixtures.mjs";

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

test("shares seek, audio controls and playback recovery, and preserves resized camera tiles", async ({ peers: { host, guest } }) => {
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
  await host.getByRole("button", { name: "Quality", exact: true }).click();
  await expect(host.getByText("Choose ⚙ in the YouTube player")).toBeVisible();
  await host.getByRole("button", { name: "Done", exact: true }).click();
  const seek = host.getByRole("slider", { name: "Seek for everyone" });
  await seek.fill("28");
  await expect(guest.locator("#watch-seek-notice")).toContainText("Alex jumped to 0:28");
  await host.getByRole("slider", { name: "YouTube volume" }).fill("43");
  expect(await host.evaluate(() => window.testPlayer.volume)).toBe(43);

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

test("ignores stale shared playback reports and retries a paused player locally", async ({ peers: { host } }) => {
  await host.clock.install();
  await mockYouTube(host);
  const signal = await mockSignaling(host);
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  const watch = { id: "shared-video", videoId: "M7lc1UVf-VE", position: 0, playing: false, revision: 3 };
  signal.send({ type: "watch-state", watch });
  const play = host.locator("#watch-play");
  await expect(play).toBeEnabled();
  signal.send({ type: "watch-state", watch: { ...watch, position: 60, revision: 2 } });
  expect(await host.evaluate(() => window.testPlayer.position)).toBe(0);
  await host.evaluate(() => window.testPlayer.changeState(1));
  await expect(play).toHaveAccessibleName("Pause video for everyone");
  signal.send({ type: "watch-state", watch });
  await expect(play).toHaveAccessibleName("Pause video for everyone");
  await host.clock.fastForward(3800);
  signal.send({ type: "watch-state", watch });
  await expect(play).toHaveAccessibleName("Play video for everyone");
  await host.locator("#watch-panel").dispatchEvent("pointerdown");
  await host.getByRole("button", { name: "Quality", exact: true }).click();
  await host.clock.runFor(4100);
  await expect(host.getByText("Choose ⚙ in the YouTube player")).toBeVisible();
  await host.getByRole("button", { name: "Done", exact: true }).click();
  await host.clock.runFor(4100);
  await expect(host.locator("#watch-panel")).toHaveAttribute("data-controls-idle", "");
  const syncId = signal.sent.find(message => message.type === "watch-sync").requestId;
  signal.send({ type: "watch-state", watch, requestId: syncId });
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
