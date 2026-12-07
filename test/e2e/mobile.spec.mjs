import { connectPeers, expect, mockYouTube, shareVideo, test } from "./fixtures.mjs";

test.use({ guestTouch: true });

test("keeps the dock and chat accessible in a narrow touch call", async ({ peers: { host, guest } }) => {
  await guest.setViewportSize({ width: 320, height: 568 });
  await guest.clock.install();
  await guest.addInitScript(() => {
    const viewport = new EventTarget();
    Object.defineProperties(viewport, {
      height: { get: () => window.testKeyboardOpen ? 320 : innerHeight },
      offsetTop: { value: 0 },
    });
    Object.defineProperty(window, "visualViewport", { value: viewport });
  });
  await connectPeers(host, guest);

  await guest.clock.fastForward(4000);
  const dock = guest.locator(".call-dock");
  await expect(dock).toBeVisible();
  const bounds = await dock.evaluate(dock => {
    const targets = Array.from(dock.querySelectorAll("button")).filter(button => button.getClientRects().length);
    const fits = targets.every(button => {
      const box = button.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && box.height >= 44 && box.width >= 44;
    });
    return { fits, noOverflow: document.documentElement.scrollWidth === innerWidth };
  });
  expect(bounds).toEqual({ fits: true, noOverflow: true });

  await guest.getByRole("button", { name: "Chat", exact: true }).click();
  const chat = guest.locator("#chat");
  const chatBottom = await chat.evaluate(panel => panel.getBoundingClientRect().bottom);
  const dockTop = (await dock.boundingBox()).y;
  const self = await guest.locator(".participant-local").boundingBox();
  expect(chatBottom).toBeLessThan(dockTop);
  expect(self.y + self.height).toBeLessThan(dockTop);

  const message = guest.getByRole("textbox", { name: "Message", exact: true });
  await message.focus();
  await guest.evaluate(() => {
    window.testKeyboardOpen = true;
    visualViewport.dispatchEvent(new Event("resize"));
  });
  expect((await message.boundingBox()).y + (await message.boundingBox()).height).toBeLessThan(320);
  await message.fill("Message from a narrow phone");
  await guest.getByRole("button", { name: "Send message" }).click();
  await expect(guest.getByRole("log")).toContainText("Message from a narrow phone");
});

test("keeps the call dock below playback controls on small screens", async ({ peers: { host, guest } }) => {
  await guest.setViewportSize({ width: 667, height: 320 });
  await guest.clock.install();
  await mockYouTube(host);
  await mockYouTube(guest);
  await connectPeers(host, guest);
  await shareVideo(host);

  const stop = guest.getByRole("button", { name: "Stop watching" });
  await expect(stop).toBeVisible();
  const stage = guest.locator("#video-stage");
  for (const viewport of [{ width: 667, height: 320 }, { width: 320, height: 568 }]) {
    await guest.setViewportSize(viewport);
    await expect.poll(() => stage.evaluate(element => {
      const { top, bottom } = element.getBoundingClientRect();
      const bar = element.querySelector(".call-bar").getBoundingClientRect();
      const controls = element.querySelector(".watch-controls").getBoundingClientRect();
      return controls.top >= top && bar.top - controls.bottom >= 12 && bar.bottom <= bottom;
    })).toBe(true);
    await stop.click({ trial: true });
  }
  await stop.click();
  await expect(guest.locator("#watch-panel")).toBeHidden();
  await guest.clock.fastForward(4000);
  await expect(guest.getByRole("button", { name: "Hang up" })).toBeVisible();
});
