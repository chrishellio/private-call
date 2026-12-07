import assert from "node:assert/strict";
import test from "node:test";
import { readClientSignal, readServerSignal } from "../public/signaling.mjs";

test("client signals normalize chat and relay only recognized ICE and SDP fields", () => {
  const parse = message => readClientSignal(JSON.stringify(message));
  assert.deepEqual(parse({ type: "chat", from: "forged", to: "peer", message: " hello " }),
    { type: "chat", to: "peer", message: "hello" });
  assert.equal(parse({ type: "chat", message: "a".repeat(1500) }).message.length, 1000);

  const description = { type: "offer", sdp: "test" };
  assert.deepEqual(parse({ to: "peer", description: { ...description, extra: true } }), { to: "peer", description });
  const candidate = { candidate: "candidate:test", sdpMid: null, sdpMLineIndex: 0, usernameFragment: "test" };
  assert.deepEqual(parse({ to: "peer", candidate: { ...candidate, extra: true } }), { to: "peer", candidate });

  for (const invalid of [
    { type: "hello", name: "Guest", resume: "true" },
    { type: "admit", to: "" },
    { type: "restart-request" },
    { type: "profile", to: 42 },
    { to: "peer", candidate: { ...candidate, sdpMid: [] } },
    { to: "peer", candidate: { ...candidate, sdpMLineIndex: 65536 } },
    { to: "peer", candidate: { ...candidate, usernameFragment: 1 } },
  ]) assert.equal(parse(invalid), null);
  const credentials = { type: "hello", name: "Host", hostKey: null };
  assert.deepEqual(parse(credentials), credentials);
});

test("server signals accept current and legacy playback state and reject invalid payloads", () => {
  const parse = message => readServerSignal(JSON.stringify(message));
  const watch = { id: "shared", videoId: "M7lc1UVf-VE", position: 10, playing: false, revision: 1 };
  const shared = { type: "watch-state", watch, seekBy: "Guest", requestId: 2 };
  assert.deepEqual(parse(shared), shared);
  const live = { ...shared, watch: { ...watch, rate: 1.5 } };
  assert.deepEqual(parse(live), live);
  assert.deepEqual(parse({ type: "watch-state", watch: null }), { type: "watch-state", watch: null });

  for (const invalid of [
    { ...shared, watch: { ...watch, videoId: null } },
    { ...shared, watch: { ...watch, position: -1 } },
    { ...shared, watch: { ...watch, playing: "false" } },
    { ...shared, watch: { ...watch, revision: -1 } },
    { ...shared, watch: { ...watch, rate: 0 } },
    { ...shared, requestId: "2" },
    { ...shared, seekBy: {} },
    { type: "admitted", host: "true" },
    { type: "admitted", host: true, resumeToken: [] },
    { type: "resumed", host: null },
    { type: "participant-joined", from: "peer", replace: 1 },
    { type: "join-request", from: "peer", name: {} },
    { type: "participant-left", from: [] },
    { type: "profile", from: "peer", name: "Guest", muted: 1 },
    { type: "chat", from: "peer", message: " " },
    { from: "peer", description: { type: "rollback", sdp: "" } },
  ]) assert.equal(parse(invalid), null);
  assert.deepEqual(parse({ type: "restart-request", from: "peer" }), { type: "restart-request", from: "peer" });
});

test("ICE configuration requires a positive lifetime and valid URL and credential types", () => {
  const iceServers = [{ urls: ["turns:turn.example:443"], username: "test", credential: "temporary" }];
  const config = { type: "ice-config", iceServers, ttl: 60 };
  assert.deepEqual(readServerSignal(JSON.stringify(config)), config);
  for (const invalid of [
    { ...config, ttl: 0 },
    { ...config, ttl: "60" },
    { ...config, iceServers: undefined },
    { ...config, iceServers: [null] },
    { ...config, iceServers: [{ urls: [] }] },
    { ...config, iceServers: [{ urls: [""] }] },
    { ...config, iceServers: [{ urls: "", username: "test" }] },
    { ...config, iceServers: [{ urls: "stun:example.com", username: 1 }] },
    { ...config, iceServers: [{ urls: "stun:example.com", credential: {} }] },
  ]) assert.equal(readServerSignal(JSON.stringify(invalid)), null);
});

test("rejects malformed, binary, and oversized messages at both boundaries", () => {
  for (const parse of [readClientSignal, readServerSignal]) {
    for (const raw of ["{", "null", "[]", "true", new Uint8Array(2), " ".repeat(65_537)]) {
      assert.equal(parse(raw), null);
    }
  }
});
