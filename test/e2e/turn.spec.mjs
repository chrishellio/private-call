import { callStatus, changePeerState, connectPeers, expect, mockSignaling, startCall, test } from "./fixtures.mjs";

const iceServers = [{ urls: "turns:turn.example:443?transport=tcp", username: "test", credential: "temporary" }];

async function interceptIce(page) {
  let requests = 0;
  await page.routeWebSocket(/\/signal\?room=/, socket => {
    const server = socket.connectToServer();
    server.onMessage(raw => {
      const message = JSON.parse(raw);
      socket.send(JSON.stringify(message.type === "admitted" ? { ...message, turn: true } : message));
    });
    socket.onMessage(raw => {
      if (JSON.parse(raw).type !== "ice-config") {
        server.send(raw);
        return;
      }
      requests += 1;
      socket.send(JSON.stringify({ type: "ice-config", iceServers, ttl: 60 }));
    });
  });
  return () => requests;
}

test("configures TURN on both peers and refreshes it before ICE restart", async ({ peers: { host, guest } }) => {
  await host.clock.install();
  await guest.clock.install();
  const hostRequests = await interceptIce(host);
  const guestRequests = await interceptIce(guest);
  await connectPeers(host, guest);

  for (const page of [host, guest]) {
    expect(await page.evaluate(() => window.testPeers[0].requestedIceServers)).toEqual(iceServers);
  }
  expect(hostRequests()).toBe(1);
  expect(guestRequests()).toBe(1);

  await host.clock.fastForward(31_000);
  await guest.clock.fastForward(31_000);
  await changePeerState(host, "failed");
  await expect.poll(hostRequests).toBe(2);
  await expect.poll(guestRequests).toBe(2);
});

test("continues SDP negotiation when a configured TURN service times out", async ({ peers: { host } }) => {
  await host.clock.install();
  const signal = await mockSignaling(host, false);
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for the host to admit you…");
  signal.send({ type: "admitted", host: true, turn: true });
  signal.send({ type: "participant-joined", from: "peer", offerer: true });
  await expect.poll(() => signal.sent.filter(message => message.type === "ice-config").length).toBe(1);
  expect(signal.sent.some(message => message.description)).toBe(false);
  await host.clock.fastForward(4100);
  await expect.poll(() => signal.sent.some(message => message.description?.type === "offer")).toBe(true);
});

test("keeps the existing ICE configuration if the browser rejects relay settings", async ({ peers: { host } }) => {
  const signal = await mockSignaling(host, false);
  await host.addInitScript(() => {
    RTCPeerConnection.prototype.setConfiguration = () => { throw new Error("Relay configuration rejected"); };
  });
  await startCall(host);
  await expect(callStatus(host)).toHaveText("Waiting for the host to admit you…");
  signal.send({ type: "admitted", host: true, turn: true });
  signal.send({ type: "participant-joined", from: "peer", offerer: true });
  await expect.poll(() => signal.sent.filter(message => message.type === "ice-config").length).toBe(1);
  signal.send({ type: "ice-config", iceServers, ttl: 3600 });
  await expect.poll(() => signal.sent.some(message => message.description?.type === "offer")).toBe(true);
});
