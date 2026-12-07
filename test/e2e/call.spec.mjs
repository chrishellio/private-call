import { callStatus, changePeerState, connectPeers, drag, expect, mockSignaling, requestAdmission, startCall, test } from "./fixtures.mjs";

test("copies an invite, admits a guest, exchanges video and chat, and keeps the invite on hang-up", async ({ peers: { host, guest } }) => {
  await host.clock.install();
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  const soloLayoutFits = () => host.evaluate(() => {
    const video = document.querySelector(".participant-local").getBoundingClientRect();
    const controls = document.querySelector(".call-dock").getBoundingClientRect();
    return video.height > 0 && controls.top - video.bottom >= 8;
  });
  const originalViewport = host.viewportSize();
  for (const viewport of [{ width: 1280, height: 480 }, { width: 390, height: 420 }]) {
    await host.setViewportSize(viewport);
    await expect.poll(soloLayoutFits).toBe(true);
  }
  await host.setViewportSize(originalViewport);
  const stage = host.locator("#video-stage");
  const stageButtons = [host.locator("#fullscreen"), host.locator("#toggle-chat")];
  await stage.dispatchEvent("pointermove");
  await host.clock.fastForward(3600);
  for (const button of stageButtons) await expect(button).toBeHidden();
  await stage.dispatchEvent("pointermove");
  for (const button of stageButtons) await expect(button).toBeVisible();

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
    for (const selector of ["#local", ".participant-remote video"]) {
      await expect(page.locator(selector)).toHaveCSS("transform", "matrix(-1, 0, 0, 1, 0, 0)");
    }
  }

  await host.getByRole("button", { name: "Mute", exact: true }).click();
  await expect(guest.locator(".participant-remote").getByRole("img", { name: "Microphone muted" })).toBeVisible();
  await host.getByRole("button", { name: "Camera off", exact: true }).click();
  const remoteVideo = guest.locator(".participant-remote video");
  await expect(remoteVideo).toHaveAttribute("data-camera-off", "");
  await host.getByRole("button", { name: "Unmute", exact: true }).click();
  await host.getByRole("button", { name: "Camera on", exact: true }).click();
  await expect(remoteVideo).not.toHaveAttribute("data-camera-off", "");
  await remoteVideo.dispatchEvent("keydown", { key: "Enter" });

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

test("broadcasts group chat and keeps the remaining call active when a guest leaves", async ({ peers: { host, guest } }) => {
  const third = await guest.context().newPage();
  await connectPeers(host, guest);
  await requestAdmission(third, host.url());
  await host.getByRole("button", { name: "Allow", exact: true }).click();
  for (const page of [host, guest, third]) {
    await expect(callStatus(page)).toHaveText("3 people in the call");
    await page.getByRole("button", { name: "Chat", exact: true }).click();
  }
  await guest.getByRole("textbox", { name: "Message", exact: true }).fill("Hello, everyone");
  await guest.getByRole("button", { name: "Send message" }).click();
  await expect(host.getByRole("log")).toContainText("Hello, everyone");
  await expect(third.getByRole("log")).toContainText("Hello, everyone");
  await third.getByRole("button", { name: "Hang up" }).click();
  for (const page of [host, guest]) {
    await expect(callStatus(page)).toHaveText("2 people in the call");
    await expect(page.getByRole("log")).toContainText("Hello, everyone");
  }
});

test("supports queued messages, unread chat, keyboard and pointer resizing, and host removal", async ({ peers: { host, guest } }) => {
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await host.getByRole("button", { name: "Chat", exact: true }).click();
  await host.getByRole("textbox", { name: "Message", exact: true }).fill("Queued before guests join");
  await host.getByRole("button", { name: "Send message" }).click();
  await requestAdmission(guest, host.url());
  await host.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(guest.getByRole("button", { name: "Chat, 1 unread messages" })).toBeVisible();
  await guest.getByRole("button", { name: "Chat, 1 unread messages" }).click();
  await expect(guest.getByRole("log")).toContainText("Queued before guests join");
  for (const [page, keys, direction] of [
    [host, ["ArrowLeft", "ArrowRight"], [-30, 0]],
    [guest, ["ArrowUp", "ArrowDown"], [0, -30]],
  ]) {
    const separator = page.getByRole("separator", { name: "Resize chat" });
    for (const key of ["Home", "End", ...keys, "Tab"]) await separator.press(key);
    await drag(page, separator, ...direction);
    await expect(separator).toHaveAttribute("aria-valuetext", /pixels/);
    await page.getByRole("button", { name: "Close chat" }).press("Escape");
    await expect(page.getByRole("log")).toBeHidden();
  }
  host.once("dialog", dialog => dialog.dismiss());
  await host.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(callStatus(host)).toHaveText("2 people in the call");
  host.once("dialog", dialog => dialog.accept());
  await host.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(callStatus(guest)).toHaveText("The host removed you from the call.");
});

test("handles a full room, duplicate host, unwanted signaling events, and clipboard denial", async ({ peers: { host, guest } }) => {
  const hostSignal = await mockSignaling(host);
  const guestSignal = await mockSignaling(guest, false);
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");

  await host.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error("Clipboard disabled"));
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("offline"));
  });
  await host.getByRole("button", { name: "Copy guest link" }).click();
  await expect(host.locator("#copy-status")).toContainText("address bar");

  await requestAdmission(guest, host.url());
  guestSignal.send({ type: "host-already-active" });
  await expect(callStatus(guest)).toContainText("Another host is active");
  await guestSignal.close(4003);
  await expect(callStatus(guest)).toHaveText("This call already has four people.");
  await requestAdmission(guest, host.url());
  await guestSignal.close(4006);
  await expect(callStatus(guest)).toHaveText("Host code not accepted. Try again.");

  hostSignal.send({ type: "join-request", name: "No ID" });
  hostSignal.send({ type: "join-request", from: "pending" });
  hostSignal.send({ type: "join-request", from: "pending", name: "Duplicate" });
  await expect(host.getByText("Guest wants to join")).toHaveCount(1);
  hostSignal.send({ type: "join-request-left", from: "pending" });
  hostSignal.send({ type: "participant-left", from: "absent" });
  await expect(host.getByText("Guest wants to join")).toBeHidden();
  hostSignal.send({ type: "host" });
  await expect(callStatus(host)).toHaveText("You are now the host.");
  await hostSignal.close(1001);
  await expect(callStatus(host)).toHaveText("Call service connection closed. Join again.");
});

test("detects an unresponsive signaling socket and stops retrying after one minute", async ({ peers: { host } }) => {
  await host.clock.install();
  await host.addInitScript(() => Object.defineProperty(document, "hidden", { configurable: true, value: false }));
  const signal = await mockSignaling(host, false);
  await startCall(host);
  await expect.poll(() => signal.sent.some(message => message.type === "hello")).toBe(true);
  signal.send({ type: "admitted", host: true, resumeToken: "test-resume-token" });
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await host.clock.fastForward(10_000);
  await expect.poll(() => signal.sent.some(message => message.type === "ping")).toBe(true);
  await host.clock.fastForward(10_000);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await host.clock.fastForward(10_000);
  await expect(callStatus(host)).toContainText("Call connection interrupted");
  await host.clock.runFor(550);
  await expect.poll(() => signal.sent.some(message => message.type === "resume")).toBe(true);
  await host.clock.fastForward(60_000);
  await expect(callStatus(host)).toHaveText("Couldn’t reconnect to the call service. Join again.");
});

test("retries promptly when connectivity returns and stops if the room reservation expired", async ({ peers: { host } }) => {
  await host.clock.install();
  const signal = await mockSignaling(host, false);
  await startCall(host);
  await expect.poll(() => signal.sent.some(message => message.type === "hello")).toBe(true);
  signal.send({ type: "admitted", host: true, resumeToken: "test-resume-token" });
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await host.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
  });
  await expect.poll(() => signal.sent.filter(message => message.type === "ping").length).toBe(2);
  await host.clock.pauseAt(new Date(await host.evaluate(() => Date.now() + 2000)));
  await host.evaluate(() => {
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("offline"));
  });
  await expect(callStatus(host)).toContainText("Call connection interrupted");
  await host.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => signal.sent.filter(message => message.type === "resume").length).toBe(1);
  signal.send({ type: "participant-joined", from: "peer-before-resume" });
  await host.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(host.locator(".participant-remote")).toHaveCount(0);
  expect(signal.sent.filter(message => message.type === "resume")).toHaveLength(1);
  await signal.close(4007);
  await expect(callStatus(host)).toHaveText("Your place in the call expired. Join again.");
  await host.clock.fastForward(10_000);
  expect(signal.sent.filter(message => message.type === "resume")).toHaveLength(1);
});

test("reports connection statistics, attempts ICE recovery and keeps chat after a media timeout", async ({ peers: { host, guest } }) => {
  await host.clock.install();
  await guest.clock.install();
  await connectPeers(host, guest);
  await host.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    window.testPeers[0].getStats = async () => new Map([
      ["pair", { type: "candidate-pair", state: "succeeded", nominated: true, currentRoundTripTime: 0.025 }],
      ["inbound", { type: "inbound-rtp", kind: "video", frameWidth: 640, frameHeight: 360, framesDecoded: 10, packetsLost: 1 }],
      ["outbound", { type: "outbound-rtp", kind: "video", frameWidth: 1280, frameHeight: 720, framesEncoded: 30, framesPerSecond: 15 }],
    ]);
  });
  await host.clock.runFor(1600);
  await expect(host.locator("#outgoing")).toHaveText("Sending 1280 × 720 · 15 fps");
  await host.evaluate(() => {
    window.testPeers[0].getStats = async () => { throw new Error("Peer is closing"); };
  });
  await changePeerState(host, "failed");
  await expect(callStatus(host)).toHaveText("Reconnecting…");
  await host.clock.runFor(1600);
  const recoveryLogged = () => host.evaluate(() => JSON.parse(localStorage.getItem("private-call-diagnostics-v1")).some(entry => entry.event === "ice-restart-requested"));
  await expect.poll(recoveryLogged).toBe(true);
  await changePeerState(guest, "disconnected");
  await guest.clock.runFor(2100);
  await host.clock.fastForward(31000);
  await expect(host.locator(".participant-remote")).toHaveCount(1);
  await expect(callStatus(host)).toHaveText("A participant’s video connection is unavailable.");
  for (const page of [host, guest]) {
    await page.locator("#video-stage").dispatchEvent("pointermove");
    await page.getByRole("button", { name: "Chat", exact: true }).click();
  }
  await guest.getByRole("textbox", { name: "Message", exact: true }).fill("Chat still works");
  await guest.getByRole("button", { name: "Send message" }).click();
  await expect(host.getByRole("log")).toContainText("Chat still works");
});

test("retries unanswered ICE offers after the recovery notice times out", async ({ peers: { host } }) => {
  const signal = await mockSignaling(host);
  await host.clock.install();
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  signal.send({ type: "participant-joined", from: "peer-one", offerer: true });
  const offers = () => signal.sent.filter(message => message.description?.type === "offer");
  await expect.poll(() => offers().length).toBe(1);

  await changePeerState(host, "failed");
  await host.clock.runFor(32_100);
  await expect(callStatus(host)).toHaveText("A participant’s video connection is unavailable.");
  const attempts = offers().length;
  expect(attempts).toBeGreaterThan(1);

  await host.clock.runFor(15_100);
  await expect.poll(() => offers().length).toBeGreaterThan(attempts);
});

test("bounds queued chat and unread badges, ignores peer replays, and reports bad negotiation", async ({ peers: { host } }) => {
  const signal = await mockSignaling(host);
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for participants…");
  await host.getByRole("button", { name: "Chat", exact: true }).click();
  await host.evaluate(() => {
    const input = document.getElementById("chat-message");
    const form = document.getElementById("chat-form");
    for (let index = 0; index <= 200; index++) {
      input.value = `Message ${index}`;
      form.requestSubmit();
    }
    input.value = " ";
    form.requestSubmit();
  });
  await expect(host.getByRole("log").locator(".chat-row")).toHaveCount(200);
  await expect(host.getByRole("log").getByText("Message 0", { exact: true })).toHaveCount(0);
  await host.getByRole("button", { name: "Close chat" }).click();

  signal.send({ type: "participant-joined", from: "peer-one" });
  signal.send({ type: "participant-joined", from: "peer-one" });
  signal.send({ type: "participant-joined", from: "peer-two" });
  await expect(host.locator(".participant-remote")).toHaveCount(2);
  expect(signal.sent.filter(message => message.type === "chat" && message.to === "peer-one")).toHaveLength(200);
  signal.send({ type: "profile", from: "peer-one", name: "" });
  signal.send({ type: "profile", from: "peer-one", name: 7 });
  signal.send({ type: "chat", from: "peer-one", message: " " });
  signal.send({ type: "chat", from: "unknown", message: "Ignored" });
  for (let index = 0; index < 101; index++) {
    signal.send({ type: "chat", from: "peer-one", message: `Incoming ${index}` });
  }
  await expect(host.locator("#chat-unread")).toHaveText("99+");

  signal.send({ type: "restart-request", from: "peer-one" });
  signal.send({ from: "peer-one", candidate: { candidate: "candidate:test" } });
  signal.send({ from: "peer-one", description: { type: "offer", sdp: "test-invalid-sdp" } });
  await expect(host.locator("#notice")).toContainText("connection could not be established");
  await changePeerState(host, "closed");
  await expect(host.locator(".participant-remote")).toHaveCount(1);
  await host.evaluate(() => {
    const retiredPeer = window.testPeers[0];
    retiredPeer.dispatchEvent(new Event("connectionstatechange"));
    retiredPeer.dispatchEvent(new Event("track"));
  });
  await expect(host.locator(".participant-remote")).toHaveCount(1);
});
