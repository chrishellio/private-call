import assert from "node:assert/strict";
import test from "node:test";
import worker, { Room } from "../worker.mjs";

function createRoom(hostKey = "test-host-code", env = {}) {
  const sockets = [];
  const room = new Room({ getWebSockets: () => sockets, acceptWebSocket: socket => sockets.push(socket) }, { HOST_KEY: hostKey, ...env });
  function connect(id, attach = true) {
    let attachment = id ? { id, approved: false, host: false, name: "Guest" } : undefined;
    const socket = {
      readyState: 1,
      messages: [],
      deserializeAttachment: () => structuredClone(attachment),
      serializeAttachment: value => { attachment = structuredClone(value); },
      send(raw) { this.messages.push(JSON.parse(raw)); },
      close(code) {
        this.code = code;
        this.readyState = 3;
        room.webSocketClose(this);
      },
      receive(message) { return room.webSocketMessage(this, JSON.stringify(message)); },
    };
    if (attach) sockets.push(socket);
    return socket;
  }
  return { connect, room };
}

test("only same-origin WebSocket requests for valid rooms reach the binding", async () => {
  const url = "https://call.example/signal?room=" + "a".repeat(48);
  const headers = { Origin: "https://call.example", Upgrade: "websocket" };
  const env = {
    ROOMS: {
      idFromName: name => name,
      get: name => ({ fetch: () => new Response(name) }),
    },
  };
  assert.equal(worker.fetch(new Request(url), env).status, 403);
  assert.equal(worker.fetch(new Request(url, { headers: { ...headers, Origin: "https://other.example" } }), env).status, 403);
  assert.equal(worker.fetch(new Request(url + "x", { headers }), env).status, 404);
  assert.equal(await worker.fetch(new Request(url, { headers }), env).text(), "a".repeat(48));
});

test("hosts authenticate, admit guests, and remove participants", () => {
  const { connect } = createRoom();
  const invalid = connect("invalid");
  invalid.receive({ type: "hello", name: "Invalid", hostKey: "wrong" });
  assert.equal(invalid.code, 4006);

  const host = connect("host");
  const guest = connect("guest");
  host.receive({ type: "hello", name: "Host", hostKey: "test-host-code" });
  assert.deepEqual(host.messages[0], { type: "admitted", host: true });
  guest.receive({ type: "hello", name: "Guest" });
  assert.deepEqual(host.messages.at(-1), { type: "join-request", from: "guest", name: "Guest" });
  guest.receive({ type: "admit", to: "guest" });
  guest.receive({ type: "chat", message: "Still in the lobby" });
  assert.equal(guest.messages.length, 0);
  assert.equal(host.messages.at(-1).type, "join-request");

  host.receive({ type: "admit", to: "guest" });
  assert.deepEqual(guest.messages[0], { type: "admitted", host: false });
  assert.deepEqual(host.messages.at(-1), { type: "participant-joined", from: "guest", offerer: true });
  host.receive({ type: "remove", to: "guest" });
  assert.equal(guest.code, 4004);
  assert.deepEqual(host.messages.at(-1), { type: "participant-left", from: "guest" });
});

test("relays admit only recognized payloads and assign the sender on the server", () => {
  const { connect } = createRoom();
  const host = connect("host");
  const guest = connect("guest");
  host.receive({ type: "hello", name: "Host", hostKey: "test-host-code" });
  guest.receive({ type: "hello", name: "Guest" });
  host.receive({ type: "admit", to: "guest" });
  host.messages.length = 0;
  guest.receive({ type: "unrecognized", to: "host", description: { type: "offer", sdp: "test" } });
  assert.deepEqual(host.messages, []);

  guest.receive({ type: "chat", from: "someone-else", message: " hi " });
  assert.deepEqual(host.messages[0], { type: "chat", from: "guest", message: "hi" });
  guest.receive({ to: "host", description: { type: "offer", sdp: "test" } });
  assert.deepEqual(host.messages[1], { from: "guest", description: { type: "offer", sdp: "test" } });
});

test("shared playback reaches late arrivals and honors playback transitions", () => {
  const { connect } = createRoom();
  const host = connect("host");
  host.receive({ type: "hello", name: "Host", hostKey: "test-host-code" });
  host.receive({ type: "watch-command", action: "share", videoId: "M7lc1UVf-VE" });
  const watch = host.messages.at(-1).watch;
  assert.equal(watch.playing, false);
  assert.equal(watch.position, 0);

  const guest = connect("guest");
  guest.receive({ type: "hello", name: "Viewer" });
  host.receive({ type: "admit", to: "guest" });
  assert.deepEqual(guest.messages.at(-1).watch, watch);
  guest.receive({ type: "watch-command", action: "seek", id: watch.id, position: 15 });
  assert.equal(host.messages.at(-1).watch.position, 15);
  assert.equal(host.messages.at(-1).seekBy, "Viewer");
  host.receive({ type: "watch-command", action: "play", id: watch.id });
  assert.equal(guest.messages.at(-1).watch.playing, true);
  guest.receive({ type: "watch-sync", requestId: 7 });
  assert.equal(guest.messages.at(-1).requestId, 7);
  const playing = guest.messages.at(-1).watch;
  guest.receive({ type: "watch-command", action: "ended", id: watch.id, revision: playing.revision - 1 });
  assert.equal(guest.messages.at(-1).watch, playing);
  guest.receive({ type: "watch-command", action: "ended", id: watch.id, revision: playing.revision });
  assert.equal(host.messages.at(-1).watch.playing, false);
  assert.equal(host.messages.at(-1).watch.position, 0);
  assert.deepEqual(guest.messages.at(-1).watch, host.messages.at(-1).watch);

  host.receive({ type: "watch-command", action: "play", id: watch.id });
  assert.equal(guest.messages.at(-1).watch.playing, true);
  host.receive({ type: "watch-command", action: "stop", id: watch.id });
  assert.equal(guest.messages.at(-1).watch, null);
});

test("the host sees only guests who requested admission, and a full room answers pending requests", () => {
  const { connect } = createRoom();
  const idle = connect("idle");
  const waiting = connect("waiting");
  waiting.receive({ type: "hello", name: "Waiting" });
  const host = connect("host");
  host.receive({ type: "hello", name: "Host", hostKey: "test-host-code" });
  assert.deepEqual(host.messages.slice(1), [{ type: "join-request", from: "waiting", name: "Waiting" }]);
  host.receive({ type: "admit", to: "idle" });
  assert.deepEqual(idle.messages, []);

  for (const id of ["first", "second", "third"]) {
    const guest = connect(id);
    guest.receive({ type: "hello", name: id });
    host.receive({ type: "admit", to: id });
    assert.equal(guest.messages[0].type, "admitted");
  }
  host.receive({ type: "admit", to: "waiting" });
  assert.equal(waiting.code, 4003);
  assert.deepEqual(host.messages.at(-1), { type: "join-request-left", from: "waiting" });
});

test("the WebSocket handshake allocates a participant and rejects excess pending sockets", t => {
  const { connect, room } = createRoom();
  const client = {};
  let server;
  t.mock.method(globalThis, "Response", function (body, options) { return { body, ...options }; });
  Object.defineProperty(globalThis, "WebSocketPair", {
    configurable: true,
    value: function () { server = connect(undefined, false); return [client, server]; },
  });
  t.after(() => { delete globalThis.WebSocketPair; });
  assert.deepEqual(room.fetch(), { body: null, status: 101, webSocket: client });
  assert.match(server.deserializeAttachment().id, /^[\w-]{36}$/);
  for (let index = 0; index < 7; index++) room.fetch();
  room.fetch();
  assert.equal(server.code, 4003);
});

test("rejects malformed traffic and preserves the active host during a second sign-in", () => {
  const { connect, room } = createRoom();
  const host = connect("host");
  const guest = connect("guest");
  const isolated = connect(undefined);
  for (const raw of ["{", "null", "4", new Uint8Array(2), "x".repeat(32_001)]) {
    room.webSocketMessage(guest, raw);
  }
  room.webSocketMessage(isolated, "{}");
  assert.deepEqual(guest.messages, []);
  host.receive({ type: "hello", name: " ", hostKey: "test-host-code" });
  guest.receive({ type: "hello", name: "Second host", hostKey: "test-host-code" });
  assert.equal(guest.messages[0].type, "host-already-active");
  assert.equal(host.messages.at(-1).name, "Second host");
  host.receive({ type: "admit", to: "host" });
  host.receive({ type: "deny", to: "guest" });
  assert.equal(guest.code, 4005);
  assert.equal(host.messages.at(-1).type, "join-request-left");
  const rejected = connect("rejected");
  rejected.receive({ type: "hello", name: "Guest", hostKey: "xxxx-host-code" });
  assert.equal(rejected.code, 4006);
  const missingSecret = createRoom("").connect("unconfigured");
  missingSecret.receive({ type: "hello", name: "Guest", hostKey: "" });
  assert.equal(missingSecret.code, 4006);
});

test("relays profile, ICE and restart messages and clears playback on host departure", () => {
  const { connect } = createRoom();
  const host = connect("host");
  const guest = connect("guest");
  host.receive({ type: "hello", name: "Host", hostKey: "test-host-code" });
  guest.receive({ type: "hello", name: "Guest" });
  host.receive({ type: "admit", to: "guest" });
  guest.receive({ type: "profile", name: 7, muted: true, cameraOff: true });
  assert.deepEqual(host.messages.at(-1), { type: "profile", name: "Guest", muted: true, cameraOff: true, from: "guest" });
  guest.receive({ to: "host", candidate: { candidate: "candidate:test" } });
  assert.deepEqual(host.messages.at(-1), { candidate: { candidate: "candidate:test" }, from: "guest" });
  guest.receive({ type: "restart-request", to: "host" });
  assert.deepEqual(host.messages.at(-1), { type: "restart-request", from: "guest" });
  const delivered = host.messages.length;
  guest.receive({ type: "chat", message: "  " });
  guest.receive({ candidate: { candidate: "candidate:test" } });
  guest.receive({ to: "host", description: { type: "rollback" } });
  assert.equal(host.messages.length, delivered);
  host.receive({ type: "watch-command", action: "share", videoId: "M7lc1UVf-VE" });
  const id = guest.messages.at(-1).watch.id;
  host.receive({ type: "watch-command", action: "play", id });
  host.receive({ type: "watch-command", action: "pause", id });
  assert.equal(guest.messages.at(-1).watch.playing, false);
  host.receive({ type: "watch-command", action: "pause", id });
  host.receive({ type: "watch-command", action: "ignored", id });
  guest.receive({ type: "watch-sync", requestId: "invalid" });
  assert.equal(guest.messages.at(-1).requestId, undefined);
  host.receive({ type: "leave" });
  assert.deepEqual(guest.messages.at(-1), { type: "watch-state", watch: null });
  guest.receive({ type: "watch-command", action: "share", videoId: "M7lc1UVf-VE" });
  guest.receive({ type: "hello", name: "New host", hostKey: "test-host-code" });
  assert.deepEqual(guest.messages.at(-1), { type: "host" });
});

test("issues short-lived TURN credentials only to admitted sockets and throttles duplicates", async t => {
  const { connect } = createRoom("test-host-code", { TURN_KEY_ID: "relay-key", TURN_KEY_API_TOKEN: "server-only" });
  const iceServers = [{ urls: "turns:turn.example:443?transport=tcp", username: "temporary", credential: "short-lived" }];
  const fetchTurn = t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, "https://rtc.live.cloudflare.com/v1/turn/keys/relay-key/credentials/generate-ice-servers");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.Authorization, "Bearer server-only");
    assert.deepEqual(JSON.parse(request.body), { ttl: 3600 });
    return Response.json({ iceServers });
  });
  const host = connect("host");
  const guest = connect("guest");
  guest.receive({ type: "hello", name: "Guest" });
  await guest.receive({ type: "ice-config" });
  assert.equal(fetchTurn.mock.callCount(), 0);

  host.receive({ type: "hello", name: "Host", hostKey: "test-host-code" });
  assert.deepEqual(host.messages[0], { type: "admitted", host: true, turn: true });
  host.receive({ type: "admit", to: "guest" });
  assert.deepEqual(guest.messages[0], { type: "admitted", host: false, turn: true });
  await Promise.all([guest.receive({ type: "ice-config" }), guest.receive({ type: "ice-config" })]);
  assert.equal(fetchTurn.mock.callCount(), 1);
  assert.deepEqual(guest.messages.at(-1), { type: "ice-config", iceServers, ttl: 3600 });
  assert.equal(host.messages.some(message => message.type === "ice-config"), false);
  assert.doesNotMatch(JSON.stringify(guest.messages), /server-only/);
});

test("falls back to direct ICE when TURN is disabled, broken or unavailable", async t => {
  const disabled = createRoom().connect("host");
  disabled.receive({ type: "hello", name: "Host", hostKey: "test-host-code" });
  await disabled.receive({ type: "ice-config" });
  assert.equal(disabled.messages.length, 1);

  const { connect } = createRoom("test-host-code", { TURN_KEY_ID: "relay-key", TURN_KEY_API_TOKEN: "test" });
  const host = connect("host");
  host.receive({ type: "hello", name: "Host", hostKey: "test-host-code" });
  const fetchTurn = t.mock.method(globalThis, "fetch", async () => {});
  for (const response of [new Response(null, { status: 503 }), Response.json({ iceServers: null }), new Error("offline")]) {
    const guest = connect(crypto.randomUUID());
    const id = guest.deserializeAttachment().id;
    guest.receive({ type: "hello", name: "Guest" });
    host.receive({ type: "admit", to: id });
    fetchTurn.mock.mockImplementation(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    await guest.receive({ type: "ice-config" });
    assert.deepEqual(guest.messages.at(-1), { type: "ice-config", iceServers: [], ttl: 3600 });
    guest.close(1000);
  }
  fetchTurn.mock.mockImplementation(async () => {
    host.close(1000);
    return Response.json({ iceServers: [] });
  });
  await host.receive({ type: "ice-config" });
  assert.equal(host.messages.some(message => message.type === "ice-config"), false);
});
