const MAX_PARTICIPANTS = 4;
const MAX_CONNECTIONS = 8;
const MAX_MESSAGE_LENGTH = 32_000;
const TURN_TTL_SECONDS = 3600;
const TURN_REQUEST_INTERVAL = 15_000;

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    const room = url.searchParams.get("room");
    if (url.pathname !== "/signal" || !/^[a-f0-9]{48}$/.test(room ?? "")) return new Response("Not found", { status: 404 });
    if (request.headers.get("Origin") !== url.origin || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket required", { status: 403 });
    }
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);
  },
};

function validHostKey(candidate, expected) {
  if (typeof candidate !== "string" || typeof expected !== "string" || !expected || candidate.length > 128) return false;
  const actual = new TextEncoder().encode(candidate);
  const secret = new TextEncoder().encode(expected);
  if (actual.length !== secret.length) return false;
  let difference = 0;
  for (let index = 0; index < secret.length; index++) difference |= actual[index] ^ secret[index];
  return difference === 0;
}

function relayPayload(message) {
  switch (message.type) {
    case "profile":
      return {
        type: "profile",
        name: typeof message.name === "string" ? message.name.slice(0, 40) : "Guest",
        muted: message.muted === true,
        cameraOff: message.cameraOff === true,
      };
    case "chat": {
      const body = typeof message.message === "string" && message.message.slice(0, 1000).trim();
      return body ? { type: "chat", message: body } : null;
    }
    case "restart-request":
      return { type: "restart-request" };
    case undefined: {
      const { description, candidate } = message;
      if (["offer", "answer"].includes(description?.type) && typeof description.sdp === "string") {
        return { description: { type: description.type, sdp: description.sdp } };
      }
      if (typeof candidate?.candidate === "string") {
        return { candidate };
      }
      return null;
    }
    default:
      return null;
  }
}

export class Room {
  constructor(state, env) { this.state = state; this.env = env; }
  sockets() { return this.state.getWebSockets().filter(socket => socket.readyState === 1 && socket.deserializeAttachment()?.id); }
  participants() { return this.sockets().filter(socket => socket.deserializeAttachment().approved); }
  host() { return this.participants().find(socket => socket.deserializeAttachment().host); }

  fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    const peers = this.participants();
    const sockets = this.sockets();
    this.state.acceptWebSocket(server);
    if (peers.length >= MAX_PARTICIPANTS || sockets.length >= MAX_CONNECTIONS) {
      server.close(4003, "Call is full");
    } else {
      const id = crypto.randomUUID();
      server.serializeAttachment({ id, approved: false, host: false, name: "Guest" });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(sender, raw) {
    const attachment = sender.deserializeAttachment();
    if (!attachment?.id || typeof raw !== "string" || raw.length > MAX_MESSAGE_LENGTH) return;
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (!message || typeof message !== "object") return;
    if (message.type === "hello" && typeof message.name === "string") {
      attachment.name = message.name.slice(0, 40).trim() || "Guest";
      if (message.hostKey !== undefined && !validHostKey(message.hostKey, this.env.HOST_KEY)) {
        sender.send(JSON.stringify({ type: "host-auth-failed" }));
        sender.close(4006, "Host verification failed");
        return;
      }
      if (message.hostKey && !this.host()) {
        const wasApproved = attachment.approved;
        const peers = this.participants().filter(peer => peer !== sender);
        attachment.approved = attachment.host = true;
        sender.serializeAttachment(attachment);
        if (wasApproved) sender.send(JSON.stringify({ type: "host" }));
        else this.admit(sender, true);
        if (!wasApproved) {
          for (const peer of peers) {
            sender.send(JSON.stringify({ type: "participant-joined", from: peer.deserializeAttachment().id }));
            peer.send(JSON.stringify({ type: "participant-joined", from: attachment.id, offerer: true }));
          }
        }
        for (const pending of this.sockets()) {
          const guest = pending.deserializeAttachment();
          if (guest.requested && !guest.approved) {
            sender.send(JSON.stringify({ type: "join-request", from: guest.id, name: guest.name }));
          }
        }
        return;
      }
      attachment.requested = !attachment.approved;
      sender.serializeAttachment(attachment);
      if (message.hostKey) sender.send(JSON.stringify({ type: "host-already-active" }));
      if (!attachment.approved) this.host()?.send(JSON.stringify({ type: "join-request", from: attachment.id, name: attachment.name }));
      return;
    }
    if (attachment.host && (message.type === "admit" || message.type === "deny" || message.type === "remove")) {
      const target = this.sockets().find(socket => socket.deserializeAttachment().id === message.to);
      if (!target || target === sender) return;
      const guest = target.deserializeAttachment();
      if (message.type === "remove" && guest.approved) {
        target.close(4004, "Removed by host");
      } else if (!guest.approved && message.type === "deny") {
        target.close(4005, "Join request declined");
      } else if (!guest.approved && guest.requested && message.type === "admit") {
        if (this.participants().length >= MAX_PARTICIPANTS) {
          target.close(4003, "Call is full");
          return;
        }
        guest.approved = true;
        target.serializeAttachment(guest);
        this.admit(target, false);
        for (const peer of this.participants()) {
          if (peer === target) continue;
          target.send(JSON.stringify({ type: "participant-joined", from: peer.deserializeAttachment().id }));
          peer.send(JSON.stringify({ type: "participant-joined", from: guest.id, offerer: true }));
        }
        this.sendWatch(target, sender.deserializeAttachment().watch);
      }
      return;
    }
    if (!attachment.approved) return;
    if (message.type === "ice-config") return this.sendIceConfig(sender, attachment);
    if (message.type === "leave") {
      sender.close(1000, "Left call");
      return;
    }
    if (message.type === "watch-sync") {
      const watch = this.host()?.deserializeAttachment()?.watch;
      this.sendWatch(sender, watch, undefined, Number.isSafeInteger(message.requestId) ? message.requestId : undefined);
      return;
    }
    if (message.type === "watch-command") {
      this.updateWatch(message, attachment.name);
      return;
    }
    const relay = relayPayload(message);
    if (!relay) return;
    const broadcast = (relay.type === "profile" || relay.type === "chat") && message.to === undefined;
    if (!broadcast && typeof message.to !== "string") return;
    const payload = JSON.stringify({ ...relay, from: attachment.id });
    for (const peer of this.participants()) {
      if (peer !== sender && (broadcast || peer.deserializeAttachment().id === message.to)) peer.send(payload);
    }
  }

  admit(socket, host) {
    const turn = Boolean(this.env.TURN_KEY_ID && this.env.TURN_KEY_API_TOKEN);
    socket.send(JSON.stringify({ type: "admitted", host, ...(turn ? { turn } : {}) }));
  }

  async sendIceConfig(socket, attachment) {
    const { TURN_KEY_ID, TURN_KEY_API_TOKEN } = this.env;
    if (!TURN_KEY_ID || !TURN_KEY_API_TOKEN) return;
    const now = Date.now();
    if (now - (attachment.turnRequestedAt ?? 0) < TURN_REQUEST_INTERVAL) return;
    socket.serializeAttachment({ ...attachment, turnRequestedAt: now });

    let iceServers = [];
    try {
      const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(TURN_KEY_ID)}/credentials/generate-ice-servers`;
      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${TURN_KEY_API_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) {
        const payload = await response.json();
        if (Array.isArray(payload.iceServers)) iceServers = payload.iceServers;
      }
    } catch {
      // The client can still attempt a direct connection.
    }
    if (socket.readyState === 1) {
      socket.send(JSON.stringify({ type: "ice-config", iceServers, ttl: TURN_TTL_SECONDS }));
    }
  }

  sendWatch(socket, watch, seekBy, requestId) {
    const position = watch && (watch.position + (watch.playing ? (Date.now() - watch.updatedAt) / 1000 : 0));
    socket.send(JSON.stringify({ type: "watch-state", watch: watch ? { ...watch, position } : null, seekBy, requestId }));
  }

  updateWatch(message, name) {
    const host = this.host();
    if (!host) return;
    const attachment = host.deserializeAttachment();
    const current = attachment.watch;
    let watch;
    let seekBy;
    if (message.action === "share" && typeof message.videoId === "string" && /^[\w-]{11}$/.test(message.videoId)) {
      watch = { id: crypto.randomUUID(), videoId: message.videoId, position: 0, playing: false, updatedAt: Date.now(), revision: (current?.revision ?? 0) + 1 };
    } else {
      if (!current || current.id !== message.id) return;
      if (message.action === "stop") {
        watch = null;
      } else if (message.action === "seek" && Number.isFinite(message.position)) {
        const position = Math.min(86400, Math.max(0, message.position));
        watch = { ...current, position, updatedAt: Date.now(), revision: current.revision + 1 };
        seekBy = name || "Guest";
      } else if (message.action === "ended") {
        if (!current.playing || current.revision !== message.revision) return;
        watch = { ...current, position: 0, playing: false, updatedAt: Date.now(), revision: current.revision + 1 };
      } else if (message.action === "play" || message.action === "pause") {
        const playing = message.action === "play";
        if (playing === current.playing) return;
        const position = current.position + (current.playing ? (Date.now() - current.updatedAt) / 1000 : 0);
        watch = { ...current, position, playing, updatedAt: Date.now(), revision: current.revision + 1 };
      } else {
        return;
      }
    }
    host.serializeAttachment({ ...attachment, watch });
    for (const socket of this.participants()) this.sendWatch(socket, watch, seekBy);
  }

  notifyLeave(id, sender) {
    for (const peer of this.participants()) {
      if (peer !== sender) peer.send(JSON.stringify({ type: "participant-left", from: id }));
    }
  }

  webSocketClose(sender) {
    const attachment = sender.deserializeAttachment();
    if (!attachment?.id) return;
    if (attachment.approved) this.notifyLeave(attachment.id, sender);
    else if (attachment.requested) this.host()?.send(JSON.stringify({ type: "join-request-left", from: attachment.id }));
    if (attachment.host) for (const peer of this.participants()) this.sendWatch(peer, null);
  }
}
