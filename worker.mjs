import { readClientSignal } from "./public/signaling.mjs";

const MAX_PARTICIPANTS = 4;
const MAX_CONNECTIONS = 8;
const TURN_TTL_SECONDS = 3600;
const TURN_REQUEST_INTERVAL = 15_000;
const RESUME_GRACE_MS = 90_000;

function send(socket, payload) {
  try {
    socket?.send(payload);
  } catch {
    // A socket can drop between collecting the room's participants and sending.
    try { socket.close(1011, "Connection interrupted"); } catch {}
  }
}

function watchPosition(watch, now) {
  return watch.position + (watch.playing ? (now - watch.updatedAt) / 1000 * (watch.rate ?? 1) : 0);
}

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

export class Room {
  constructor(state, env) { this.state = state; this.env = env; }
  sockets() { return this.state.getWebSockets().filter(socket => socket.readyState === 1 && socket.deserializeAttachment()?.id); }
  participants() { return this.sockets().filter(socket => socket.deserializeAttachment().approved); }
  host() { return this.participants().find(socket => socket.deserializeAttachment().host); }
  suspended() { return this.state.storage.kv.get("suspended") ?? []; }
  participantCount() { return this.participants().length + this.suspended().length; }

  fetch(request) {
    const [client, server] = Object.values(new WebSocketPair());
    const sockets = this.sockets();
    const resumeOnly = request && new URL(request.url).searchParams.get("resume") === "1";
    this.state.acceptWebSocket(server);
    if (sockets.length >= MAX_CONNECTIONS || (!resumeOnly && this.participantCount() >= MAX_PARTICIPANTS)) {
      server.close(4003, "Call is full");
    } else {
      const id = crypto.randomUUID();
      server.serializeAttachment({ id, approved: false, host: false, name: "Guest", resumeOnly });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(sender, raw) {
    const attachment = sender.deserializeAttachment();
    if (!attachment?.id) return;
    const message = readClientSignal(raw);
    if (!message) return;
    if (attachment.resumeOnly || message.type === "resume") {
      if (attachment.resumeOnly && message.type === "resume") this.resume(sender, message.token);
      return;
    }
    if (message.type === "hello") {
      attachment.name = message.name.slice(0, 40).trim() || "Guest";
      if (message.hostKey !== undefined && !validHostKey(message.hostKey, this.env.HOST_KEY)) {
        send(sender, JSON.stringify({ type: "host-auth-failed" }));
        this.closeParticipant(sender, 4006, "Host verification failed");
        return;
      }
      if (!attachment.approved) attachment.canResume = message.resume === true;
      if (message.hostKey && !this.host() && !this.suspended().some(peer => peer.host)) {
        if (!attachment.approved && this.participantCount() >= MAX_PARTICIPANTS) {
          sender.close(4003, "Call is full");
          return;
        }
        const wasApproved = attachment.approved;
        const peers = this.participants().filter(peer => peer !== sender);
        attachment.approved = attachment.host = true;
        sender.serializeAttachment(attachment);
        if (wasApproved) send(sender, JSON.stringify({ type: "host" }));
        else this.admit(sender, true);
        if (!wasApproved) {
          for (const peer of peers) {
            send(sender, JSON.stringify({ type: "participant-joined", from: peer.deserializeAttachment().id }));
            send(peer, JSON.stringify({ type: "participant-joined", from: attachment.id, offerer: true }));
          }
        }
        for (const pending of this.sockets()) {
          const guest = pending.deserializeAttachment();
          if (guest.requested && !guest.approved) {
            send(sender, JSON.stringify({ type: "join-request", from: guest.id, name: guest.name }));
          }
        }
        return;
      }
      attachment.requested = !attachment.approved;
      sender.serializeAttachment(attachment);
      if (message.hostKey) send(sender, JSON.stringify({ type: "host-already-active" }));
      if (!attachment.approved) send(this.host(), JSON.stringify({ type: "join-request", from: attachment.id, name: attachment.name }));
      return;
    }
    if (message.type === "admit" || message.type === "deny" || message.type === "remove") {
      if (!attachment.host) return;
      const target = this.sockets().find(socket => socket.deserializeAttachment().id === message.to);
      if (!target) {
        if (message.type === "remove") {
          const suspended = this.suspended();
          const guest = suspended.find(peer => peer.id === message.to && !peer.host);
          if (guest) {
            this.state.storage.kv.put("suspended", suspended.filter(peer => peer !== guest));
            this.depart(guest);
          }
        }
        return;
      }
      if (target === sender) return;
      const guest = target.deserializeAttachment();
      if (message.type === "remove" && guest.approved) {
        this.closeParticipant(target, 4004, "Removed by host");
      } else if (!guest.approved && message.type === "deny") {
        this.closeParticipant(target, 4005, "Join request declined");
      } else if (!guest.approved && guest.requested && message.type === "admit") {
        if (this.participantCount() >= MAX_PARTICIPANTS) {
          target.close(4003, "Call is full");
          return;
        }
        guest.approved = true;
        target.serializeAttachment(guest);
        this.admit(target, false);
        for (const peer of this.participants()) {
          if (peer === target) continue;
          send(target, JSON.stringify({ type: "participant-joined", from: peer.deserializeAttachment().id }));
          send(peer, JSON.stringify({ type: "participant-joined", from: guest.id, offerer: true }));
        }
        this.sendWatch(target, sender.deserializeAttachment().watch);
      }
      return;
    }
    if (!attachment.approved) return;
    if (message.type === "ping") {
      send(sender, JSON.stringify({ type: "pong" }));
      return;
    }
    if (message.type === "ice-config") return this.sendIceConfig(sender, attachment);
    if (message.type === "leave") {
      this.closeParticipant(sender, 1000, "Left call");
      return;
    }
    if (message.type === "watch-sync") {
      const watch = (this.host()?.deserializeAttachment() ?? this.suspended().find(peer => peer.host))?.watch;
      this.sendWatch(sender, watch, undefined, message.requestId);
      return;
    }
    if (message.type === "watch-command") {
      this.updateWatch(message, attachment.name);
      return;
    }
    const { to, ...relay } = message;
    const broadcast = to === undefined;
    const payload = JSON.stringify({ ...relay, from: attachment.id });
    for (const peer of this.participants()) {
      if (peer !== sender && (broadcast || peer.deserializeAttachment().id === to)) send(peer, payload);
    }
  }

  admit(socket, host) {
    const turn = Boolean(this.turnUrls().length || (this.env.TURN_KEY_ID && this.env.TURN_KEY_API_TOKEN));
    const attachment = socket.deserializeAttachment();
    const resumeToken = attachment.canResume ? crypto.randomUUID() : undefined;
    if (resumeToken) socket.serializeAttachment({ ...attachment, resumeToken });
    send(socket, JSON.stringify({ type: "admitted", host, ...(turn ? { turn } : {}), resumeToken }));
  }

  resume(socket, token) {
    if (typeof token !== "string" || token.length !== 36) {
      socket.close(4007, "Call session expired");
      return;
    }
    const peers = this.participants();
    const previous = peers.find(peer => peer.deserializeAttachment().resumeToken === token);
    const suspended = this.suspended();
    const saved = suspended.find(peer => peer.resumeToken === token && peer.expiresAt > Date.now());
    const attachment = previous?.deserializeAttachment() ?? saved;
    if (!attachment) {
      socket.close(4007, "Call session expired");
      return;
    }
    if (previous) {
      previous.serializeAttachment(null);
      previous.close(4008, "Connection replaced");
    } else {
      this.state.storage.kv.put("suspended", suspended.filter(peer => peer !== saved));
    }
    const restored = { ...attachment };
    delete restored.expiresAt;
    socket.serializeAttachment(restored);
    send(socket, JSON.stringify({ type: "resumed", host: restored.host }));
    for (const peer of peers) {
      if (peer === previous) continue;
      send(socket, JSON.stringify({ type: "participant-joined", from: peer.deserializeAttachment().id }));
      send(peer, JSON.stringify({ type: "participant-joined", from: restored.id, offerer: true, replace: true }));
    }
    if (restored.host) {
      for (const pending of this.sockets()) {
        const guest = pending.deserializeAttachment();
        if (guest.requested && !guest.approved) {
          send(socket, JSON.stringify({ type: "join-request", from: guest.id, name: guest.name }));
        }
      }
    }
    this.sendWatch(socket, (this.host()?.deserializeAttachment() ?? this.suspended().find(peer => peer.host))?.watch);
  }

  turnUrls() {
    if (!this.env.TURN_SHARED_SECRET) return [];
    return (this.env.TURN_URLS ?? "").split(",").map(url => url.trim()).filter(url => /^turns?:[^\s]+$/i.test(url));
  }

  async sendIceConfig(socket, attachment) {
    const { TURN_KEY_ID, TURN_KEY_API_TOKEN } = this.env;
    const urls = this.turnUrls();
    if (!urls.length && (!TURN_KEY_ID || !TURN_KEY_API_TOKEN)) return;
    const now = Date.now();
    if (now - (attachment.turnRequestedAt ?? 0) < TURN_REQUEST_INTERVAL) return;
    socket.serializeAttachment({ ...attachment, turnRequestedAt: now });

    let iceServers = [];
    try {
      if (urls.length) {
        const username = `${Math.floor(now / 1000) + TURN_TTL_SECONDS}:${attachment.id}`;
        const encoder = new TextEncoder();
        const key = await crypto.subtle.importKey(
          "raw", encoder.encode(this.env.TURN_SHARED_SECRET), { name: "HMAC", hash: "SHA-1" }, false, ["sign"],
        );
        const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(username));
        const credential = btoa(String.fromCharCode(...new Uint8Array(signature)));
        iceServers = [{ urls, username, credential }];
      } else {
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
      }
    } catch {
      // The client can still attempt a direct connection.
    }
    if (socket.readyState === 1) {
      send(socket, JSON.stringify({ type: "ice-config", iceServers, ttl: TURN_TTL_SECONDS }));
    }
  }

  sendWatch(socket, watch, seekBy, requestId) {
    const position = watch && watchPosition(watch, Date.now());
    send(socket, JSON.stringify({ type: "watch-state", watch: watch ? { ...watch, position } : null, seekBy, requestId }));
  }

  updateWatch(message, name) {
    const host = this.host();
    const suspended = host ? [] : this.suspended();
    const attachment = host?.deserializeAttachment() ?? suspended.find(peer => peer.host);
    if (!attachment) return;
    const current = attachment.watch;
    const now = Date.now();
    let watch;
    let seekBy;
    if (message.action === "share") {
      watch = { id: crypto.randomUUID(), videoId: message.videoId, position: 0, playing: false, rate: 1, updatedAt: now, revision: (current?.revision ?? 0) + 1 };
    } else {
      if (!current || current.id !== message.id) return;
      if (message.action === "stop") {
        watch = null;
      } else if (message.action === "seek") {
        const position = Math.min(86400, Math.max(0, message.position));
        watch = { ...current, position, updatedAt: now, revision: current.revision + 1 };
        seekBy = name || "Guest";
      } else if (message.action === "rate") {
        if (message.rate === (current.rate ?? 1)) return;
        watch = { ...current, position: watchPosition(current, now), rate: message.rate, updatedAt: now, revision: current.revision + 1 };
      } else if (message.action === "ended") {
        if (!current.playing || current.revision !== message.revision) return;
        watch = { ...current, position: 0, playing: false, updatedAt: now, revision: current.revision + 1 };
      } else if (message.action === "play" || message.action === "pause") {
        const playing = message.action === "play";
        if (playing === current.playing) return;
        watch = { ...current, position: watchPosition(current, now), playing, updatedAt: now, revision: current.revision + 1 };
      } else {
        return;
      }
    }
    const updated = { ...attachment, watch };
    if (host) host.serializeAttachment(updated);
    else this.state.storage.kv.put("suspended", suspended.map(peer => peer === attachment ? updated : peer));
    for (const socket of this.participants()) this.sendWatch(socket, watch, seekBy);
  }

  depart(attachment, sender) {
    for (const peer of this.participants()) {
      if (peer === sender) continue;
      send(peer, JSON.stringify({ type: "participant-left", from: attachment.id }));
      if (attachment.host) this.sendWatch(peer, null);
    }
  }

  closeParticipant(socket, code, reason) {
    this.detach(socket, false);
    socket.close(code, reason);
  }

  detach(sender, resumable) {
    const attachment = sender.deserializeAttachment();
    if (!attachment?.id) return;
    sender.serializeAttachment(null);
    if (resumable && attachment.resumeToken) {
      const suspended = [...this.suspended(), { ...attachment, expiresAt: Date.now() + RESUME_GRACE_MS }];
      this.state.storage.kv.put("suspended", suspended);
      return this.state.storage.setAlarm(Math.min(...suspended.map(peer => peer.expiresAt)));
    }
    if (attachment.approved) this.depart(attachment, sender);
    else if (attachment.requested) send(this.host(), JSON.stringify({ type: "join-request-left", from: attachment.id }));
  }

  webSocketClose(sender) {
    // The Worker's compatibility date requires an explicit close reply.
    if (sender.readyState === 2) sender.close();
    return this.detach(sender, true);
  }

  webSocketError(sender) {
    return this.detach(sender, true);
  }

  alarm() {
    const suspended = this.suspended();
    const now = Date.now();
    const remaining = suspended.filter(peer => peer.expiresAt > now);
    this.state.storage.kv.put("suspended", remaining);
    for (const peer of suspended) {
      if (peer.expiresAt <= now) this.depart(peer);
    }
    if (remaining.length) return this.state.storage.setAlarm(Math.min(...remaining.map(peer => peer.expiresAt)));
  }
}
