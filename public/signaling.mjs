const maxMessageLength = 32_000;
const maxServerMessageLength = 65_536;
const videoIdPattern = /^[\w-]{11}$/;

function readMessage(raw, limit) {
  if (typeof raw !== "string" || raw.length > limit) return null;
  try {
    const message = JSON.parse(raw);
    return isObject(message) ? message : null;
  } catch {
    return null;
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function isRate(value) {
  return Number.isFinite(value) && value >= 0.25 && value <= 2;
}

export function isVideoId(value) {
  return typeof value === "string" && videoIdPattern.test(value);
}

function optionalBoolean(value) {
  return value === undefined || typeof value === "boolean";
}

function isRevision(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function chatBody(value) {
  return typeof value === "string" ? value.slice(0, 1000).trim() : "";
}

function peerSignal({ description, candidate }) {
  if (isObject(description) && ["offer", "answer"].includes(description.type) && typeof description.sdp === "string") {
    return { description: { type: description.type, sdp: description.sdp } };
  }
  if (!isObject(candidate) || typeof candidate.candidate !== "string") return null;
  const { candidate: line, sdpMid, sdpMLineIndex, usernameFragment } = candidate;
  if (sdpMid != null && typeof sdpMid !== "string" ||
      usernameFragment != null && typeof usernameFragment !== "string" ||
      sdpMLineIndex != null && (!Number.isInteger(sdpMLineIndex) || sdpMLineIndex < 0 || sdpMLineIndex > 65535)) return null;
  return { candidate: { candidate: line, sdpMid, sdpMLineIndex, usernameFragment } };
}

function validWatchCommand(message) {
  if (message.action === "share") return isVideoId(message.videoId);
  if (!isId(message.id)) return false;
  switch (message.action) {
    case "seek": return Number.isFinite(message.position);
    case "rate": return isRate(message.rate);
    case "ended": return isRevision(message.revision);
    case "stop":
    case "play":
    case "pause": return true;
    default: return false;
  }
}

export function readClientSignal(raw) {
  const message = readMessage(raw, maxMessageLength);
  if (!message) return null;
  const { type, to } = message;
  switch (type) {
    case "hello": return typeof message.name === "string" && optionalBoolean(message.resume) ? message : null;
    // The room applies authentication policy and close codes for bad credentials.
    case "resume":
    case "ping":
    case "leave": return message;
    case "admit":
    case "deny":
    case "remove":
    case "restart-request": return isId(to) ? { type, to } : null;
    case "watch-sync":
      return { type, requestId: isRevision(message.requestId) ? message.requestId : undefined };
    case "watch-command": return validWatchCommand(message) ? message : null;
    case "profile":
      if (to !== undefined && !isId(to)) return null;
      return {
        type, to,
        name: typeof message.name === "string" ? message.name.slice(0, 40) : "Guest",
        muted: message.muted === true,
        cameraOff: message.cameraOff === true,
      };
    case "chat": {
      const body = chatBody(message.message);
      return body && (to === undefined || isId(to)) ? { type, to, message: body } : null;
    }
    case undefined: {
      const payload = isId(to) && peerSignal(message);
      return payload ? { to, ...payload } : null;
    }
    default: return null;
  }
}

function validWatchState(watch) {
  return watch === null || isObject(watch) && isId(watch.id) &&
    isVideoId(watch.videoId) && Number.isFinite(watch.position) && watch.position >= 0 &&
    typeof watch.playing === "boolean" && isRevision(watch.revision) &&
    (watch.rate === undefined || isRate(watch.rate));
}

export function readServerSignal(raw) {
  const message = readMessage(raw, maxServerMessageLength);
  if (!message) return null;
  const { type, from } = message;
  switch (type) {
    case "admitted": return typeof message.host === "boolean" &&
      (message.resumeToken === undefined || isId(message.resumeToken)) ? message : null;
    case "resumed": return typeof message.host === "boolean" ? message : null;
    case "pong":
    case "host":
    case "host-auth-failed":
    case "host-already-active": return message;
    case "watch-state": return validWatchState(message.watch) &&
      (message.requestId === undefined || isRevision(message.requestId)) &&
      (message.seekBy === undefined || typeof message.seekBy === "string") ? message : null;
    case "join-request": return isId(from) && (message.name === undefined || typeof message.name === "string") ? message : null;
    case "participant-joined":
      return isId(from) && optionalBoolean(message.offerer) && optionalBoolean(message.replace) ? message : null;
    case "join-request-left":
    case "participant-left":
    case "restart-request": return isId(from) ? message : null;
    case "profile": return isId(from) && typeof message.name === "string" &&
      optionalBoolean(message.muted) && optionalBoolean(message.cameraOff) ? message : null;
    case "chat": {
      const body = chatBody(message.message);
      return isId(from) && body ? { type, from, message: body } : null;
    }
    case undefined: {
      const payload = isId(from) && peerSignal(message);
      return payload ? { from, ...payload } : null;
    }
    default: return null;
  }
}
