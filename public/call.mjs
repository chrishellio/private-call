import { createDiagnostics } from "./diagnostics.mjs";
import { createWatch } from "./watch.mjs";

const ui = Object.fromEntries([...document.querySelectorAll("[id]")].map(node => [node.id, node]));
const defaultIceServers = [{ urls: "stun:stun.l.google.com:19302" }];
const roomPattern = /^[a-f0-9]{48}$/;
const hostStorageKey = "private-call-host-key";
const diagnostic = createDiagnostics(ui["download-diagnostics"]);
function savedHostKey() {
  try { return localStorage.getItem(hostStorageKey) || ""; } catch { return ""; }
}
function rememberHostKey(value) {
  try {
    if (value) localStorage.setItem(hostStorageKey, value);
    else localStorage.removeItem(hostStorageKey);
  } catch {}
  ui["host-remember"].checked = Boolean(value);
  ui["host-toggle"].textContent = value ? "Host access saved" : "Host sign-in";
  ui["host-forget"].hidden = !value;
}
let room = location.hash.slice(1);
if (!roomPattern.test(room)) room = "";
let call;
let preview;
let micCheck;
let devicesReady = false;
let incomingMuted = false;
window.addEventListener("online", () => diagnostic("browser-online"));
window.addEventListener("offline", () => diagnostic("browser-offline"));
const videoProfiles = {
  "4k": { width: 3840, height: 2160, maxBitrate: 24000000 },
  low: { width: 1920, height: 1080, maxBitrate: 4500000 },
};
const videoStage = ui["video-stage"];
async function setWatchVideoMode(enabled) {
  const session = call;
  if (!session) return;
  showCallBar();
  const track = session.local?.getVideoTracks()[0];
  if (!track) return;
  try {
    if (enabled) {
      await track.applyConstraints({
        width: { max: 1920 },
        height: { max: 1080 },
        frameRate: { max: 30 },
      });
    } else {
      await preferWidescreen(track, videoProfiles[session.quality]);
    }
    if (call === session) configureOutgoingVideo(session);
  } catch {
    if (call === session) {
      ui.notice.textContent = enabled
        ? "Couldn’t limit the camera to 1080p at 30 fps for shared video."
        : "Couldn’t restore the selected camera quality.";
    }
  }
}

const watch = createWatch(
  ui,
  videoStage,
  command => !!call?.admitted && send(call, command),
  () => ui.fullscreen.click(),
  setWatchVideoMode,
);
const canSelectSpeaker = typeof ui.remote.setSinkId === "function";
if (!canSelectSpeaker) {
  ui.speaker.options[0].textContent = "Use system sound settings";
}

function updateLobby() {
  ui.join.textContent = room ? "Join call" : "Start call";
  ui["lobby-heading"].textContent = room ? "Join a private call" : "Start a private call";
  ui["lobby-description"].textContent = room
    ? "Enter your name and wait for the host to let you in."
    : "Create an invite link for up to three guests. You decide who joins.";
}

updateLobby();
ui.status.textContent = room ? "Guest invitation" : "Invite-only video rooms";
rememberHostKey(savedHostKey());
ui["host-toggle"].onclick = () => {
  const open = ui["host-entry"].hidden;
  ui["host-entry"].hidden = !open;
  ui["host-toggle"].setAttribute("aria-expanded", String(open));
  ui["host-message"].textContent = open && savedHostKey() ? "This browser remembers your host code." : "";
  if (open) ui["host-code"].focus();
};
ui["host-forget"].onclick = () => {
  rememberHostKey("");
  ui["host-code"].value = "";
  ui["host-message"].textContent = "Host access removed from this browser.";
};

function deviceConstraint(deviceId) {
  return deviceId ? { deviceId: { exact: deviceId } } : true;
}

async function preferWidescreen(track, profile) {
  const capabilities = track.getCapabilities?.();
  const native = capabilities?.resizeMode?.includes("none") ? { exact: "none" } : undefined;
  const cameraSettings = { frameRate: { ideal: 30, max: 30 } };
  if (native) cameraSettings.resizeMode = native;

  for (const [width, height] of [[3840, 2160], [2560, 1440], [1920, 1080], [1280, 720], [640, 360]]) {
    if (width > profile.width) continue;
    if (width > capabilities?.width?.max || height > capabilities?.height?.max) continue;
    try {
      await track.applyConstraints({ ...cameraSettings, width: { exact: width }, height: { exact: height } });
      const actual = track.getSettings();
      if (actual.width === width && actual.height === height) return;
    } catch (error) {
      if (error.name !== "OverconstrainedError") throw error;
    }
  }

  // A camera with no usable widescreen mode can still keep its full picture.
  const width = { ideal: profile.width };
  const height = { ideal: profile.height };
  if (profile === videoProfiles.low) {
    width.max = profile.width;
    height.max = profile.height;
  }
  await track.applyConstraints({ ...cameraSettings, width, height });
}

async function capture(inputs, profile) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new DOMException("Media capture unavailable", "NotSupportedError");
  }
  const requested = Object.fromEntries(Object.entries(inputs)
    .map(([kind, deviceId]) => [kind, deviceConstraint(deviceId)]));
  const stream = await navigator.mediaDevices.getUserMedia(requested);
  const video = stream.getVideoTracks()[0];
  const audio = stream.getAudioTracks()[0];
  // Camera mode and audio processing are preferences after device selection.
  await Promise.allSettled([
    video && preferWidescreen(video, profile),
    audio?.applyConstraints({ echoCancellation: { ideal: true }, noiseSuppression: { ideal: true } }),
  ]);
  return stream;
}

function configureOutgoingVideo(session) {
  const profile = videoProfiles[session.quality];
  const participantCount = session.links.size + 1;
  const groupCall = participantCount > 2;
  const maxBitrate = groupCall ? Math.min(profile.maxBitrate, 10000000) : profile.maxBitrate;
  const { width = 0, height = 0 } = session.local.getVideoTracks()[0].getSettings();
  const scale = groupCall
    ? Math.max(1, width > height ? width / 1920 : width / 1080, width > height ? height / 1080 : height / 1920)
    : 1;
  for (const link of session.links.values()) {
    link.videoSettings = (link.videoSettings ?? Promise.resolve()).then(async () => {
      if (call !== session || !session.links.has(link.id)) return;
      const sender = link.senders.video;
      const parameters = sender.getParameters();
      const encoding = parameters.encodings?.[0];
      if (!encoding || (encoding.maxBitrate === maxBitrate && encoding.scaleResolutionDownBy === scale)) return;
      encoding.maxBitrate = maxBitrate;
      encoding.scaleResolutionDownBy = scale;
      await sender.setParameters(parameters);
    }).catch(() => {});
  }
}

const deviceFields = document.querySelector(".device-fields");
const deviceLabels = ["video", "audio", "speaker", "quality"].map(id => ui[id].closest("label"));
const devicePopovers = ["audio-settings", "speaker-settings", "video-settings"].map(id => ui[id]);
function positionDevicePopover(trigger, menu) {
  if (!menu.matches(":popover-open")) return;
  const anchor = trigger.getBoundingClientRect();
  const margin = 12;
  menu.style.left = "0px";
  menu.style.top = "0px";
  const box = menu.getBoundingClientRect();
  const width = box.width;
  const height = box.height;
  const left = Math.max(margin, Math.min(innerWidth - width - margin, anchor.left + anchor.width / 2 - width / 2));
  const spaceAbove = anchor.top - margin;
  const spaceBelow = innerHeight - anchor.bottom - margin;
  const side = height <= spaceAbove || spaceAbove >= spaceBelow ? "top" : "bottom";
  const top = side === "top"
    ? Math.max(margin, anchor.top - height - 10)
    : Math.min(innerHeight - height - margin, anchor.bottom + 10);
  menu.dataset.side = side;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.setProperty("--popover-arrow-x", `${Math.max(12, Math.min(width - 12, anchor.left + anchor.width / 2 - left))}px`);
}
for (const menu of devicePopovers) {
  const trigger = document.querySelector(`[popovertarget="${menu.id}"]`);
  menu.addEventListener("toggle", () => {
    if (menu.matches(":popover-open")) requestAnimationFrame(() => positionDevicePopover(trigger, menu));
  });
}
function repositionOpenDevicePopovers() {
  for (const menu of devicePopovers) {
    if (menu.matches(":popover-open")) {
      const trigger = document.querySelector(`[popovertarget="${menu.id}"]`);
      positionDevicePopover(trigger, menu);
    }
  }
}
window.addEventListener("resize", repositionOpenDevicePopovers);
window.addEventListener("scroll", repositionOpenDevicePopovers, true);
const callBar = document.querySelector(".call-bar");
const touchLayout = matchMedia("(max-width: 850px) and (pointer: coarse)");
const callBarObserver = new ResizeObserver(() => {
  videoStage.parentElement.style.setProperty("--call-bar-height", Math.ceil(callBar.getBoundingClientRect().height) + "px");
});
callBarObserver.observe(callBar);
let controlsTimer;
const fullscreenButtons = [ui.fullscreen, ui["exit-fullscreen"]];

function setControlsIdle(idle) {
  callBar.classList.toggle("is-idle", idle);
  callBar.inert = idle;
  for (const button of fullscreenButtons) {
    button.classList.toggle("is-idle", idle);
    button.inert = idle;
  }
}

function showCallBar() {
  if (!call) return;
  clearTimeout(controlsTimer);
  setControlsIdle(false);
  if (touchLayout.matches && !videoStage.hasAttribute("data-watching")) return;
  controlsTimer = setTimeout(() => {
    if (document.activeElement?.matches(":focus-visible") && callBar.contains(document.activeElement) ||
        fullscreenButtons.includes(document.activeElement) && document.activeElement.matches(":focus-visible") ||
        ui["watch-dialog"].open || [...callBar.querySelectorAll("[popover]")].some(menu => menu.matches(":popover-open"))) {
      showCallBar();
      return;
    }
    setControlsIdle(true);
  }, 3500);
}

videoStage.addEventListener("pointermove", showCallBar);
videoStage.addEventListener("pointerdown", showCallBar);
document.addEventListener("keydown", showCallBar);
callBar.addEventListener("focusin", showCallBar);
for (const button of fullscreenButtons) button.addEventListener("focusin", showCallBar);
for (const menu of callBar.querySelectorAll("[popover]")) menu.addEventListener("toggle", showCallBar);

function controls(active) {
  clearTimeout(controlsTimer);
  setControlsIdle(false);
  ui["device-dock"].hidden = !active;
  ui["join-form"].hidden = active;
  document.querySelector(".workspace").toggleAttribute("data-in-call", active);
  deviceFields.hidden = ui["devices-heading"].hidden = active;
  deviceLabels.forEach((label, index) => {
    const menu = ui[[ "video-settings", "audio-settings", "speaker-settings", "video-settings" ][index]];
    if (!active && menu.matches(":popover-open")) menu.hidePopover();
    (active ? menu : deviceFields).append(label);
  });
  ui["mic-control"].hidden = ui["camera-control"].hidden = !active;
  ui.leave.hidden = !active;
  for (const name of ["mute", "camera", "leave", "copy"]) {
    ui[name].disabled = !active;
  }
  ui.join.disabled = active;
  ui.invite.hidden = !active || !call?.admitted;
  if (active) showCallBar();
}

function deviceMenus(enabled) {
  ui.video.disabled = ui.audio.disabled = !enabled;
}

function videoControls(enabled) {
  ui.video.disabled = ui.quality.disabled = !enabled;
}

async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  for (const [kind, type] of [["video", "videoinput"], ["audio", "audioinput"]]) {
    const menu = ui[kind];
    const selected = menu.value;
    const options = devices.filter(device => device.kind === type &&
      device.deviceId && device.deviceId !== "default");
    menu.replaceChildren(new Option("System default", ""), ...options.map((device, index) =>
      new Option(device.label || `Device ${index + 1}`, device.deviceId)));
    if (options.some(device => device.deviceId === selected)) menu.value = selected;
  }
  if (canSelectSpeaker) {
    const outputs = devices.filter(device => device.kind === "audiooutput" &&
      device.deviceId && device.deviceId !== "default");
    const active = ui.remote.sinkId;
    ui.speaker.replaceChildren(new Option("System default", ""), ...outputs.map((device, index) =>
      new Option(device.label || `Speaker ${index + 1}`, device.deviceId)));
    if (active && !outputs.some(device => device.deviceId === active)) {
      ui.speaker.add(new Option("Previous speaker (unavailable)", active));
    }
    ui.speaker.value = active || "";
    ui.speaker.disabled = ui.speaker.options.length < 2;
  }
  devicesReady = true;
}

function mediaError(error, subject) {
  switch (error.name) {
    case "NotSupportedError":
      return window.isSecureContext
        ? "This browser does not support camera and microphone access."
        : "Open this call over HTTPS or localhost to use your camera and microphone.";
    case "NotAllowedError":
      return `Allow ${subject} access in your browser, then try again.`;
    case "NotFoundError":
    case "OverconstrainedError":
      return `Your browser couldn’t find the selected ${subject}. Refresh devices or choose System default.`;
    case "NotReadableError":
      return `Your browser couldn’t open the ${subject}. Check whether another app is using it.`;
    default:
      return `Your browser couldn’t use the ${subject}. Try another device.`;
  }
}

function stopPreview() {
  if (micCheck) {
    cancelAnimationFrame(micCheck.frame);
    micCheck.context.close().catch(() => {});
    micCheck = undefined;
  }
  preview = undefined;
  showMicLevel(0);
  ui["preview-checks"].hidden = true;
  ui["speaker-tone"].pause();
  ui.setup.textContent = "Preview devices";
}

function showMicLevel(level, paused = false) {
  ui["mic-fill"].style.transform = `scaleX(${level / 100})`;
  ui["mic-level"].setAttribute("aria-valuenow", String(level));
  ui["mic-reading"].textContent = paused ? "Paused" : `${level}%`;
}

function monitorMic(stream) {
  if (!micCheck) return;
  const check = micCheck;
  const { context, analyser } = check;
  const source = context.createMediaStreamSource(stream);
  check.source?.disconnect();
  cancelAnimationFrame(check.frame);
  check.source = source;
  source.connect(analyser);
  if (context.state === "suspended") context.resume().catch(() => {});
  const samples = new Float32Array(analyser.fftSize);
  const bytes = new Uint8Array(analyser.fftSize);
  let level = 0;
  let displayed = -1;
  let wasPaused;
  const update = () => {
    if (micCheck !== check) return;
    const paused = context.state !== "running";
    if (!paused) {
      if (typeof analyser.getFloatTimeDomainData === "function") {
        analyser.getFloatTimeDomainData(samples);
      } else {
        analyser.getByteTimeDomainData(bytes);
        for (let i = 0; i < bytes.length; i++) samples[i] = (bytes[i] - 128) / 128;
      }
      let sum = 0;
      let energy = 0;
      for (const sample of samples) {
        sum += sample;
        energy += sample * sample;
      }
      const mean = sum / samples.length;
      const decibels = 10 * Math.log10(Math.max(0, energy / samples.length - mean * mean));
      const next = Math.max(0, Math.min(1, (decibels + 55) / 45));
      level = Math.max(next, level * 0.9);
    } else {
      level = 0;
    }
    const percent = Math.round(level * 100);
    if (percent !== displayed || paused !== wasPaused) {
      showMicLevel(percent, paused);
      displayed = percent;
      wasPaused = paused;
    }
    check.frame = requestAnimationFrame(update);
  };
  update();
}

ui["test-speaker"].onclick = async () => {
  if (!preview || call) return;
  const player = ui["speaker-tone"];
  try {
    if (canSelectSpeaker) await player.setSinkId(ui.remote.sinkId || "");
    if (!preview || call) return;
    player.currentTime = 0;
    await player.play();
  } catch {
    if (preview) ui.notice.textContent = "Couldn’t play the test tone on this speaker.";
  }
};

ui.setup.onclick = async () => {
  if (call || ui.setup.disabled) return;
  if (preview) {
    stopPreviewTracks();
    return;
  }
  ui.setup.disabled = ui.join.disabled = true;
  deviceMenus(false);
  ui.notice.textContent = "";
  try {
    if (typeof AudioContext === "function") {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      // Keep the analyser in the rendering graph without playing the mic back.
      const silentOutput = context.createGain();
      silentOutput.gain.value = 0;
      analyser.connect(silentOutput);
      silentOutput.connect(context.destination);
      micCheck = { context, analyser };
      context.resume().catch(() => {});
    }
    preview = await capture({ video: ui.video.value, audio: ui.audio.value }, videoProfiles[ui.quality.value]);
    ui.local.srcObject = preview;
    await listDevices();
    monitorMic(preview);
    ui["mic-level"].parentElement.hidden = !micCheck;
    ui["preview-checks"].hidden = false;
    ui.setup.textContent = "Stop preview";
  } catch (error) {
    stopPreviewTracks();
    ui.notice.textContent = mediaError(error, "camera or microphone");
  } finally {
    ui.setup.disabled = ui.join.disabled = false;
    deviceMenus(devicesReady);
  }
};

function stopPreviewTracks() {
  preview?.getTracks().forEach(track => track.stop());
  stopPreview();
  ui.local.srcObject = null;
  delete ui.local.dataset.ready;
  ui["capture-size"].textContent = "";
}

function end(session, status) {
  if (call !== session) return;
  diagnostic("call-ended", { status });
  call = undefined;
  watch.reset();
  ui["watch-open"].hidden = true;
  ui["display-name"].disabled = false;
  clearTimeout(session.restartTimer);
  clearTimeout(session.copyTimer);
  ui["copy-status"].textContent = "";
  updateParticipant("friend", "Friend", {});
  updateParticipant("local", "You", {});
  setChatOpen(false);
  ui["chat-log"].replaceChildren();
  ui["chat-form"].reset();
  updateChatComposer(false, "Join the call to chat");
  ui["join-requests"].replaceChildren();
  ui["join-requests"].hidden = true;
  delete videoStage.dataset.peer;
  delete videoStage.dataset.count;
  clearTimeout(session.timeout);
  session.finishIceRequest?.();
  clearInterval(session.stats);
  if (session.admitted) send(session, { type: "leave" });
  session.socket?.close();
  for (const id of session.links.keys()) removeParticipant(session, id);
  session.local?.getTracks().forEach(track => track.stop());
  ui.local.srcObject = ui.remote.srcObject = null;
  delete ui.local.dataset.ready;
  delete ui.remote.dataset.ready;
  ui.incoming.textContent = ui.outgoing.textContent = ui["capture-size"].textContent = ui.notice.textContent = "";
  ui.ping.textContent = "";
  ui.quality.disabled = false;
  ui.mute.textContent = "Mute";
  ui.camera.textContent = "Camera off";
  setIncomingMuted(false);
  exitGalleryFullscreen();
  controls(false);
  ui.setup.hidden = false;
  deviceMenus(devicesReady);
  if (session.createdRoom && !session.admitted) {
    room = "";
    history.replaceState(null, "", location.pathname);
  }
  updateLobby();
  ui.status.textContent = status;
}

for (const video of [ui.local, ui.remote]) {
  video.addEventListener("loadeddata", () => {
    if ((call || preview) && video.videoWidth && video.videoHeight) video.dataset.ready = "";
  });
}

ui.local.addEventListener("resize", () => {
  const { videoWidth, videoHeight } = ui.local;
  ui["capture-size"].textContent = (call || preview) && videoWidth && videoHeight
    ? `Camera ${videoWidth} × ${videoHeight}`
    : "";
});

function send(session, message) {
  if (session.socket?.readyState !== WebSocket.OPEN) return false;
  session.socket.send(JSON.stringify(message));
  return true;
}

function initials(name) {
  return name.split(/\s+/u).slice(0, 2).map(part => Array.from(part)[0]).join("").toLocaleUpperCase();
}

function updateGallery(session) {
  const links = [...session.links.values()];
  videoStage.dataset.count = String(links.length + 1);
  videoStage.toggleAttribute("data-peer", links.length > 0);
  updateChatComposer(Boolean(session.admitted));
  if (!session.admitted) {
    ui.status.textContent = "Waiting for the host to admit you…";
  } else if (!links.length) {
    ui.ping.textContent = ui.outgoing.textContent = "";
    ui.status.textContent = "Waiting for participants…";
  } else if (links.some(link => ["disconnected", "failed"].includes(link.peer.connectionState))) {
    ui.status.textContent = "Reconnecting…";
  } else if (links.every(link => link.peer.connectionState === "connected")) {
    ui.status.textContent = (links.length + 1) + " people in the call";
  } else {
    ui.status.textContent = "Connecting participants…";
  }
}

function removeParticipant(session, id) {
  const link = session.links.get(id);
  if (!link) return;
  session.links.delete(id);
  clearTimeout(link.restartTimer);
  clearTimeout(link.recoveryTimer);
  link.peer.close();
  link.video.srcObject = null;
  link.tile.remove();
  if (call === session) {
    updateGallery(session);
    configureOutgoingVideo(session);
  }
}

function relayConfig(session) {
  if (!session.turn || Date.now() < (session.iceRefreshAt ?? 0)) return;
  if (session.iceRequest) return session.iceRequest;

  session.iceRequest = new Promise(resolve => {
    const finish = message => {
      clearTimeout(timeout);
      session.finishIceRequest = undefined;
      const servers = message?.iceServers;
      if (servers?.length) session.iceServers = servers;
      // Renew before expiration. Back off briefly when the relay service is unavailable.
      session.iceRefreshAt = Date.now() + (servers?.length ? (message.ttl - 30) * 1000 : 15_000);
      resolve();
    };
    const timeout = setTimeout(finish, 4000);
    session.finishIceRequest = finish;
    if (!send(session, { type: "ice-config" })) finish();
  }).finally(() => { session.iceRequest = undefined; });
  return session.iceRequest;
}

function processSignal(link, message) {
  link.pending = link.pending.then(() => {
    if (call === link.session && link.session.links.get(link.id) === link) return signal(link, message);
  }).catch(() => {
    if (call === link.session && link.session.links.has(link.id)) {
      ui.notice.textContent = "A participant’s connection could not be established.";
    }
  });
}

function addParticipant(session, id, offerer) {
  // Signaling can be replayed during reconnects. Keep one tile and one peer
  // connection per server participant ID so a repeated join cannot leave a ghost tile.
  const existing = session.links.get(id);
  if (existing) return existing;

  const tile = ui["remote-panel"].cloneNode(true);
  const nodes = Object.fromEntries([...tile.querySelectorAll("[id]")].map(node => [node.id, node]));
  tile.removeAttribute("id");
  for (const node of Object.values(nodes)) node.removeAttribute("id");
  tile.hidden = false;
  tile.classList.add("participant-remote");
  const video = nodes.remote;
  video.muted = incomingMuted;
  const retryPlayback = () => video.play().then(() => {
    video.removeAttribute("tabindex");
    if (call === session) ui.notice.textContent = "";
  }).catch(() => {});
  video.addEventListener("click", retryPlayback);
  video.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      retryPlayback();
    }
  });
  const link = {
    id, session, tile, video, offerer, name: "Guest", label: nodes["friend-name"],
    avatar: nodes["friend-initials"], muted: nodes["friend-muted"], incoming: nodes.incoming,
    remove: nodes["remove-participant"],
    pending: Promise.resolve(), candidates: [], senders: {},
    peer: new RTCPeerConnection({ iceServers: defaultIceServers }),
  };
  link.label.textContent = "Guest";
  link.avatar.textContent = "G";
  link.remove.hidden = !session.host;
  link.remove.onclick = () => {
    if (call === session && session.host && confirm("Remove this participant from the call?")) {
      send(session, { type: "remove", to: id });
    }
  };
  session.links.set(id, link);
  ui["remote-panel"].before(tile);
  watch.layoutTiles();
  if (canSelectSpeaker) video.setSinkId(ui.remote.sinkId || "").catch(() => {});
  video.addEventListener("loadeddata", () => { video.dataset.ready = ""; });
  const { peer } = link;
  for (const track of session.local.getTracks()) {
    link.senders[track.kind] = peer.addTrack(track, session.local);
  }
  peer.ontrack = event => {
    if (!session.links.has(id)) return;
    video.srcObject = event.streams[0];
    video.play().catch(() => {
      if (call === session) {
        video.tabIndex = 0;
        ui.notice.textContent = "Tap the video to start incoming audio.";
      }
    });
  };
  peer.onicecandidate = event => {
    if (event.candidate && session.links.has(id)) send(session, { to: id, candidate: event.candidate });
  };
  peer.onconnectionstatechange = () => {
    if (!session.links.has(id)) return;
    diagnostic("peer-state", { state: peer.connectionState, ice: peer.iceConnectionState });
    if (peer.connectionState === "closed") {
      removeParticipant(session, id);
      return;
    } else if (peer.connectionState === "connected") {
      clearTimeout(link.restartTimer);
      clearTimeout(link.recoveryTimer);
      link.recovering = false;
      configureOutgoingVideo(session);
    } else if (["disconnected", "failed"].includes(peer.connectionState) && !link.recovering) {
      link.recovering = true;
      link.recoveryTimer = setTimeout(() => {
        if (call === session && session.links.get(id) === link) {
          diagnostic("peer-recovery-timeout");
          removeParticipant(session, id);
        }
      }, 30000);
      link.restartTimer = setTimeout(() => {
        if (!session.links.has(id)) return;
        diagnostic("ice-restart-requested", { offerer: !!link.offerer });
        const restart = { type: "restart-request" };
        if (link.offerer) processSignal(link, restart);
        else send(session, { ...restart, to: id });
      }, peer.connectionState === "failed" ? 0 : 2000);
    }
    updateGallery(session);
  };
  updateGallery(session);
  configureOutgoingVideo(session);
  return link;
}

async function replaceOutgoingTrack(session, kind, previous, replacement) {
  const updated = [];
  try {
    const checked = new Set();
    while (call === session) {
      const link = [...session.links.values()].find(candidate => !checked.has(candidate));
      if (!link) break;
      checked.add(link);
      const sender = link.senders[kind];
      try {
        await sender.replaceTrack(replacement);
        updated.push(sender);
      } catch (error) {
        if (session.links.has(link.id)) throw error;
      }
    }
  } catch (error) {
    await Promise.allSettled(updated.map(sender => sender.replaceTrack(previous)));
    throw error;
  }
}

async function signal(link, message) {
  const { peer, session } = link;
  if (session.turn && (message.type === "offer-now" || message.type === "restart-request" || message.description?.type === "offer")) {
    await relayConfig(session);
    if (call !== session || session.links.get(link.id) !== link) return;
    if (session.iceServers && session.iceServers !== link.iceServers) {
      try {
        peer.setConfiguration({ ...peer.getConfiguration(), iceServers: session.iceServers });
        link.iceServers = session.iceServers;
      } catch {
        diagnostic("turn-config-rejected");
      }
    }
  }
  const reply = payload => send(link.session, { ...payload, to: link.id });
  if (message.type === "offer-now" || message.type === "restart-request") {
    const restart = message.type === "restart-request";
    if (restart && (!link.offerer || link.restarting || peer.signalingState !== "stable")) return;
    if (restart) link.restarting = true;
    await peer.setLocalDescription(await peer.createOffer({ iceRestart: restart }));
    reply({ description: peer.localDescription });
  } else if (message.description) {
    await peer.setRemoteDescription(message.description);
    if (message.description.type === "answer") link.restarting = false;
    for (const candidate of link.candidates.splice(0)) await peer.addIceCandidate(candidate);
    if (message.description.type === "offer") {
      await peer.setLocalDescription(await peer.createAnswer());
      reply({ description: peer.localDescription });
    }
  } else if (message.candidate) {
    if (peer.remoteDescription) await peer.addIceCandidate(message.candidate);
    else link.candidates.push(message.candidate);
  }
}

async function stats(session) {
  if (document.hidden || session.collectingStats) return;
  session.collectingStats = true;
  try {
    const link = session.links.values().next().value;
    if (!link) return;
    const reports = await link.peer.getStats();
    if (call !== session || !session.links.has(link.id)) return;
    const entries = [...reports.values()];
    const transport = entries.find(report => report.type === "transport" && report.selectedCandidatePairId);
    const pair = transport ? reports.get(transport.selectedCandidatePairId)
      : entries.find(report => report.type === "candidate-pair" && report.nominated && report.state === "succeeded");
    const rtt = pair?.currentRoundTripTime;
    if (Date.now() - (session.lastDiagnosticAt || 0) >= 15000) {
      const inbound = entries.find(report => report.type === "inbound-rtp" && report.kind === "video");
      const outbound = entries.find(report => report.type === "outbound-rtp" && report.kind === "video");
      diagnostic("media-sample", {
        state: link.peer.connectionState,
        ice: link.peer.iceConnectionState,
        rttMs: Number.isFinite(rtt) ? Math.round(rtt * 1000) : null,
        framesReceived: inbound?.framesDecoded ?? null,
        framesSent: outbound?.framesEncoded ?? null,
        packetsLost: inbound?.packetsLost ?? null,
      });
      session.lastDiagnosticAt = Date.now();
    }
    ui.ping.textContent = link.peer.connectionState === "connected" && Number.isFinite(rtt)
      ? `Network round trip ${Math.round(rtt * 1000)} ms`
      : "";
    for (const [type, element] of [["outbound-rtp", ui.outgoing], ["inbound-rtp", link.incoming]]) {
      const video = entries.find(report =>
        report.type === type && report.kind === "video" && report.frameWidth);
      const direction = type === "outbound-rtp" ? "Sending" : "Receiving";
      element.textContent = video
        ? `${direction} ${video.frameWidth} × ${video.frameHeight}${video.framesPerSecond ? ` · ${video.framesPerSecond} fps` : ""}`
        : "";
    }
  } catch {
    // A peer can close while statistics are being collected.
  } finally {
    session.collectingStats = false;
  }
}

function updateParticipant(side, name, { muted, cameraOff }) {
  ui[side + "-name"].textContent = side === "local" && call ? name + " (you)" : name;
  ui[side + "-initials"].textContent = initials(name);
  ui[side + "-muted"].hidden = !muted;
  ui[side === "local" ? "local" : "remote"].toggleAttribute("data-camera-off", !!cameraOff);
}

function publishProfile(session, to) {
  const status = {
    muted: !session.local.getAudioTracks()[0]?.enabled,
    cameraOff: !session.local.getVideoTracks()[0]?.enabled,
  };
  updateParticipant("local", session.name, status);
  send(session, { type: "profile", to, name: session.name, ...status });
}

function updateChatComposer(enabled, waitingText) {
  ui["chat-message"].disabled = !enabled;
  ui["chat-form"].querySelector("button").disabled = !enabled;
  ui["chat-message"].placeholder = enabled ? "Type a message" : waitingText;
}

const chatToggle = ui["toggle-chat"];
let unread = 0;
function updateUnread(count) {
  unread = count;
  const badge = ui["chat-unread"];
  badge.hidden = !count;
  badge.textContent = count ? (count > 99 ? "99+" : String(count)) : "";
  chatToggle.setAttribute("aria-label", count ? "Chat, " + count + " unread messages" : "Chat");
}
function setChatOpen(open) {
  ui.chat.hidden = !open;
  chatToggle.setAttribute("aria-expanded", String(open));
  if (open || !call) updateUnread(0);
  if (open) {
    syncChatResize();
    const log = ui["chat-log"];
    log.scrollTop = log.scrollHeight;
  }
}

chatToggle.onclick = () => {
  setChatOpen(ui.chat.hidden);
  if (!ui.chat.hidden) ui["close-chat"].focus();
};
ui["close-chat"].onclick = () => {
  setChatOpen(false);
  chatToggle.focus();
};
ui.chat.addEventListener("keydown", event => {
  if (event.key === "Escape") ui["close-chat"].click();
});
const chatResize = ui["chat-resize"];
const chatWorkspace = ui.chat.closest(".workspace");
const mobileChat = matchMedia("(max-width: 850px)");
let chatDrag;

function chatResizeLimits() {
  if (mobileChat.matches) {
    const max = Math.round((window.visualViewport?.height ?? innerHeight) * .94);
    return [Math.min(220, max), max];
  }
  return [260, Math.min(720, Math.round(chatWorkspace.clientWidth * .62))];
}

function chatSize() {
  return mobileChat.matches ? ui.chat.offsetHeight : ui.chat.closest("aside").offsetWidth;
}

function syncChatResize() {
  if (ui.chat.hidden) return;
  const [min, max] = chatResizeLimits();
  chatResize.setAttribute("aria-orientation", mobileChat.matches ? "horizontal" : "vertical");
  chatResize.setAttribute("aria-valuemin", min);
  chatResize.setAttribute("aria-valuemax", max);
  chatResize.setAttribute("aria-valuenow", chatSize());
  chatResize.setAttribute("aria-valuetext", chatSize() + " pixels");
}

function resizeChat(size) {
  const [min, max] = chatResizeLimits();
  chatWorkspace.style.setProperty(mobileChat.matches ? "--chat-height" : "--chat-width",
    Math.round(Math.max(min, Math.min(size, max))) + "px");
  syncChatResize();
}

chatResize.onpointerdown = event => {
  if (!event.isPrimary || event.button !== 0) return;
  chatDrag = {
    id: event.pointerId,
    mobile: mobileChat.matches,
    origin: mobileChat.matches ? event.clientY : event.clientX,
    size: chatSize(),
  };
  chatResize.focus({ preventScroll: true });
  chatResize.setPointerCapture(event.pointerId);
};
chatResize.onpointermove = event => {
  if (chatDrag?.id !== event.pointerId || chatDrag.mobile !== mobileChat.matches) return;
  resizeChat(chatDrag.size + chatDrag.origin - (chatDrag.mobile ? event.clientY : event.clientX));
};
chatResize.onlostpointercapture = () => { chatDrag = undefined; };
chatResize.onkeydown = event => {
  const [min, max] = chatResizeLimits();
  const grow = mobileChat.matches ? "ArrowUp" : "ArrowLeft";
  const shrink = mobileChat.matches ? "ArrowDown" : "ArrowRight";
  let size;
  if (event.key === grow) size = chatSize() + 24;
  else if (event.key === shrink) size = chatSize() - 24;
  else if (event.key === "Home") size = min;
  else if (event.key === "End") size = max;
  else return;
  event.preventDefault();
  resizeChat(size);
};
window.addEventListener("resize", syncChatResize);
mobileChat.addEventListener("change", syncChatResize);

const viewport = window.visualViewport;
function updateChatViewport() {
  if (!viewport) return;
  ui.chat.style.setProperty("--chat-visible-height", viewport.height + "px");
  ui.chat.style.setProperty("--chat-keyboard-offset",
    Math.max(0, document.documentElement.clientHeight - viewport.height - viewport.offsetTop) + "px");
  syncChatResize();
}
viewport?.addEventListener("resize", updateChatViewport);
viewport?.addEventListener("scroll", updateChatViewport);
updateChatViewport();

const chatTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function addChatMessage(name, message, own = false) {
  const log = ui["chat-log"];
  const row = document.createElement("div");
  row.className = own ? "chat-row chat-row-own" : "chat-row";
  const metadata = document.createElement("div");
  metadata.className = "chat-meta";
  const author = document.createElement("strong");
  author.textContent = own ? "You" : name;
  const now = new Date();
  const time = document.createElement("time");
  time.dateTime = now.toISOString();
  time.textContent = chatTime.format(now);
  metadata.append(author, time);
  const bubble = document.createElement("p");
  bubble.className = "chat-bubble";
  bubble.textContent = message;
  row.append(metadata, bubble);
  log.append(row);
  if (log.childElementCount > 200) log.firstElementChild.remove();
  log.scrollTop = log.scrollHeight;
}

ui["chat-form"].onsubmit = event => {
  event.preventDefault();
  const input = ui["chat-message"];
  const message = input.value.trim();
  const session = call;
  if (!message || session?.socket?.readyState !== WebSocket.OPEN) return;
  if (session.links.size) {
    if (!send(session, { type: "chat", message })) return;
  } else {
    session.waitingMessages.push(message);
    if (session.waitingMessages.length > 200) session.waitingMessages.shift();
  }
  addChatMessage(session.name, message, true);
  input.value = "";
};

const displayName = ui["display-name"];
displayName.addEventListener("input", () => displayName.setCustomValidity(""));

function showJoinRequest(session, id, name) {
  if (!session.host || ui["join-requests"].querySelector('[data-id="' + id + '"]')) return;
  const row = document.createElement("div");
  row.className = "join-request";
  row.dataset.id = id;
  const label = document.createElement("span");
  label.textContent = name + " wants to join";
  const actions = document.createElement("div");
  actions.className = "join-request-actions";
  for (const [title, type, className] of [["Allow", "admit", "button-primary"], ["Decline", "deny", "button-secondary"]]) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = title;
    button.onclick = () => {
      if (call !== session || !session.host || !send(session, { type, to: id })) return;
      row.remove();
      ui["join-requests"].hidden = !ui["join-requests"].childElementCount;
    };
    actions.append(button);
  }
  row.append(label, actions);
  ui["join-requests"].append(row);
  ui["join-requests"].hidden = false;
}

ui["join-form"].onsubmit = async event => {
  event.preventDefault();
  if (call || ui.join.disabled) return;
  const name = displayName.value.trim();
  if (!name) {
    displayName.setCustomValidity("Enter a display name to join the call.");
    displayName.reportValidity();
    return;
  }
  const hostEntryOpen = !ui["host-entry"].hidden;
  const hostKey = hostEntryOpen ? (ui["host-code"].value.trim() || savedHostKey()) : (!room ? savedHostKey() : "");
  const rememberHost = ui["host-remember"].checked;
  if (!room && !hostKey) {
    ui["host-entry"].hidden = false;
    ui["host-toggle"].setAttribute("aria-expanded", "true");
    ui["host-message"].textContent = "Enter the host code to start a call.";
    ui["host-code"].focus();
    return;
  }
  const session = {
    name,
    hostKey,
    admitted: false,
    host: false,
    links: new Map(),
    waitingMessages: [],
    inputs: { video: ui.video.value, audio: ui.audio.value },
    quality: ui.quality.value,
  };
  call = session;
  diagnostic("call-started", { quality: session.quality });
  ui["display-name"].disabled = true;
  ui["local-name"].textContent = session.name + " (you)";
  ui.join.disabled = true;
  ui.quality.disabled = true;
  ui.setup.hidden = true;
  deviceMenus(false);
  ui.notice.textContent = "";
  ui.status.textContent = "Waiting for camera and microphone permission…";
  try {
    session.local = preview;
    if (preview) {
      stopPreview();
      await preferWidescreen(session.local.getVideoTracks()[0], videoProfiles[session.quality]).catch(() => {});
    } else {
      session.local = await capture(session.inputs, videoProfiles[session.quality]);
    }
    if (ui.local.srcObject !== session.local) ui.local.srcObject = session.local;
    await listDevices();
  } catch (error) {
    end(session, mediaError(error, "camera or microphone"));
    return;
  }
  try {
    if (!room) {
      room = Array.from(crypto.getRandomValues(new Uint8Array(24)),
        byte => byte.toString(16).padStart(2, "0")).join("");
      session.createdRoom = true;
      history.replaceState(null, "", `#${room}`);
    }
    deviceMenus(true);
    videoControls(true);
    publishProfile(session);
    const url = new URL("/signal", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("room", room);
    const socket = new WebSocket(url);
    session.socket = socket;
    socket.onopen = () => {
      diagnostic("signaling-open");
      clearTimeout(session.timeout);
      send(session, { type: "hello", name: session.name, ...(session.hostKey ? { hostKey: session.hostKey } : {}) });
      updateGallery(session);
      controls(true);
    };
    socket.onmessage = event => {
      if (call !== session) return;
      const message = JSON.parse(event.data);
      if (message.type === "admitted") {
        session.admitted = true;
        session.turn = message.turn === true;
        ui.invite.hidden = false;
        ui["watch-open"].hidden = false;
        session.host = message.host === true;
        if (session.host && session.hostKey) {
          rememberHostKey(rememberHost ? session.hostKey : "");
          ui["host-code"].value = "";
          ui["host-entry"].hidden = true;
          ui["host-toggle"].setAttribute("aria-expanded", "false");
        }
        updateGallery(session);
        publishProfile(session);
        return;
      }
      if (message.type === "ice-config") {
        session.finishIceRequest?.(message);
        return;
      }
      if (message.type === "watch-state") {
        watch.receive(message.watch, message.seekBy, message.requestId);
        return;
      }
      if (message.type === "host-auth-failed") {
        rememberHostKey("");
        ui["host-code"].value = "";
        ui["host-entry"].hidden = false;
        ui["host-toggle"].setAttribute("aria-expanded", "true");
        end(session, "Host code not accepted. Try again.");
        return;
      }
      if (message.type === "host-already-active") {
        ui.status.textContent = "Another host is active. Waiting to join as a guest…";
        return;
      }
      if (message.type === "host") {
        session.host = true;
        for (const link of session.links.values()) link.remove.hidden = false;
        ui.status.textContent = "You are now the host.";
        return;
      }
      if (message.type === "join-request") {
        if (typeof message.from === "string") showJoinRequest(session, message.from, typeof message.name === "string" ? message.name : "Guest");
        return;
      }
      if (message.type === "join-request-left") {
        ui["join-requests"].querySelector('[data-id="' + message.from + '"]')?.remove();
        ui["join-requests"].hidden = !ui["join-requests"].childElementCount;
        return;
      }
      if (message.type === "participant-joined") {
        if (session.links.has(message.from)) return;
        const link = addParticipant(session, message.from, message.offerer);
        publishProfile(session, link.id);
        for (const body of session.waitingMessages.splice(0)) {
          send(session, { type: "chat", to: link.id, message: body });
        }
        if (link.offerer) processSignal(link, { type: "offer-now" });
        return;
      }
      if (message.type === "participant-left") {
        removeParticipant(session, message.from);
        return;
      }
      const link = session.links.get(message.from);
      if (!link) return;
      if (message.type === "profile") {
        if (typeof message.name === "string") {
          link.name = message.name.slice(0, 40).trim() || "Guest";
          link.label.textContent = link.name;
          link.avatar.textContent = initials(link.name);
          link.muted.hidden = message.muted !== true;
          link.video.toggleAttribute("data-camera-off", message.cameraOff === true);
        }
        return;
      }
      if (message.type === "chat") {
        const body = typeof message.message === "string" && message.message.slice(0, 1000).trim();
        if (body) {
          addChatMessage(link.name, body);
          if (ui.chat.hidden) updateUnread(unread + 1);
        }
        return;
      }
      processSignal(link, message);
    };
    socket.onclose = event => {
      diagnostic("signaling-closed", { code: event.code, clean: event.wasClean });
      if (event.code === 4006) {
        rememberHostKey("");
        ui["host-code"].value = "";
        ui["host-entry"].hidden = false;
        ui["host-toggle"].setAttribute("aria-expanded", "true");
      }
      end(session, event.code === 4003 ? "This call already has four people."
      : event.code === 4004 ? "The host removed you from the call."
      : event.code === 4005 ? "The host declined your request."
      : event.code === 4006 ? "Host code not accepted. Try again."
      : "Call service connection closed. Join again.");
    };
    session.timeout = setTimeout(() => end(session, "Could not reach the call service."), 12000);
    session.stats = setInterval(() => stats(session), 1500);
  } catch {
    end(session, "Could not start the call. Try again.");
  }
};

for (const [kind, button, enabledLabel, disabledLabel] of [
  ["audio", ui.mute, "Mute", "Unmute"],
  ["video", ui.camera, "Camera off", "Camera on"],
]) {
  button.onclick = () => {
    const track = call?.local.getTracks().find(source => source.kind === kind);
    if (!track) return;
    track.enabled = !track.enabled;
    button.textContent = track.enabled ? enabledLabel : disabledLabel;
    publishProfile(call);
  };
  ui[kind].onchange = async () => {
    if (!call && preview) {
      const stream = preview;
      const previous = stream.getTracks().find(track => track.kind === kind);
      const selected = ui[kind].value;
      ui.setup.disabled = ui.join.disabled = true;
      deviceMenus(false);
      try {
        const media = await capture({ [kind]: selected }, videoProfiles[ui.quality.value]);
        const [replacement] = media.getTracks();
        stream.addTrack(replacement);
        stream.removeTrack(previous);
        previous.stop();
        if (kind === "audio") monitorMic(stream);
        ui.notice.textContent = "";
      } catch (error) {
        ui[kind].value = previous.getSettings().deviceId || "";
        if (ui[kind].selectedIndex < 0) ui[kind].value = "";
        ui.notice.textContent = mediaError(error, kind === "video" ? "camera" : "microphone");
      } finally {
        ui.setup.disabled = ui.join.disabled = false;
        deviceMenus(true);
      }
      return;
    }
    const session = call;
    if (!session?.socket || ui[kind].disabled) return;
    const previous = session.local.getTracks().find(track => track.kind === kind);
    const selected = ui[kind].value;
    let replacement;
    ui[kind].disabled = true;
    if (kind === "video") videoControls(false);
    try {
      const media = await capture({ [kind]: selected }, videoProfiles[session.quality]);
      [replacement] = media.getTracks();
      if (call !== session) return;
      replacement.enabled = previous.enabled;
      await replaceOutgoingTrack(session, kind, previous, replacement);
      if (call !== session) return;
      replacement.enabled = previous.enabled;
      session.local.removeTrack(previous);
      session.local.addTrack(replacement);
      previous.stop();
      session.inputs[kind] = selected;
      if (kind === "video") {
        if (videoStage.hasAttribute("data-watching")) await replacement.applyConstraints({
          width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 },
        }).catch(() => {});
        configureOutgoingVideo(session);
      }
      replacement = undefined;
      ui.notice.textContent = "";
    } catch (error) {
      if (call !== session) return;
      ui[kind].value = session.inputs[kind];
      ui.notice.textContent = mediaError(error, kind === "video" ? "camera" : "microphone");
    } finally {
      replacement?.stop();
      if (call === session) {
        ui[kind].disabled = false;
        if (kind === "video") videoControls(true);
      }
    }
  };
}

ui.quality.onchange = async () => {
  const session = call;
  if (!session?.socket || ui.quality.disabled) return;
  const quality = ui.quality.value;
  const profile = videoProfiles[quality];
  videoControls(false);
  try {
    await preferWidescreen(session.local.getVideoTracks()[0], profile);
    if (call !== session) return;
    session.quality = quality;
    if (videoStage.hasAttribute("data-watching")) {
      await session.local.getVideoTracks()[0].applyConstraints({
        width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 },
      });
    }
    configureOutgoingVideo(session);
    if (call === session) ui.notice.textContent = "";
  } catch {
    if (call !== session) return;
    ui.quality.value = session.quality;
    ui.notice.textContent = "Couldn’t change video quality on this camera.";
  } finally {
    if (call === session) videoControls(true);
  }
};

ui.speaker.onchange = async () => {
  if (!canSelectSpeaker || ui.speaker.disabled) return;
  ui.speaker.disabled = true;
  try {
    await ui.remote.setSinkId(ui.speaker.value);
    await Promise.all([...call?.links.values() ?? []].map(link => link.video.setSinkId(ui.remote.sinkId)));
    ui.notice.textContent = "";
  } catch {
    ui.notice.textContent = "Couldn’t switch speakers. Try System default or change the output in your sound settings.";
  } finally {
    if ([...ui.speaker.options].some(option => option.value === (ui.remote.sinkId || ""))) {
      ui.speaker.value = ui.remote.sinkId || "";
    }
    ui.speaker.disabled = ui.speaker.options.length < 2;
  }
};

function setIncomingMuted(muted) {
  incomingMuted = muted;
  ui.remote.muted = muted;
  for (const link of call?.links.values() ?? []) link.video.muted = muted;
  watch.setMuted(muted);
  const button = ui["speaker-mute"];
  button.setAttribute("aria-pressed", String(muted));
  button.setAttribute("aria-label", muted ? "Unmute incoming sound" : "Mute incoming sound");
  button.title = muted ? "Unmute incoming sound" : "Mute incoming sound";
}

ui["speaker-mute"].onclick = () => setIncomingMuted(!incomingMuted);

function exitGalleryFullscreen() {
  if (videoStage.hasAttribute("data-expanded")) {
    videoStage.removeAttribute("data-expanded");
    resetSelfPosition();
    ui.fullscreen.focus();
  }
  if (document.fullscreenElement === videoStage) document.exitFullscreen().catch(() => {});
}

const selfTile = document.querySelector(".participant-local");
let selfDrag;
function resetSelfPosition() {
  selfDrag = undefined;
  selfTile.style.left = selfTile.style.top = selfTile.style.right = selfTile.style.bottom = "";
}
selfTile.addEventListener("pointerdown", event => {
  if (!event.isPrimary || event.button !== 0 || !videoStage.hasAttribute("data-peer") ||
      videoStage.hasAttribute("data-watching") ||
      !(document.fullscreenElement === videoStage || videoStage.hasAttribute("data-expanded"))) return;
  const parent = selfTile.parentElement.getBoundingClientRect();
  const tile = selfTile.getBoundingClientRect();
  selfDrag = { id: event.pointerId, x: event.clientX, y: event.clientY,
    left: tile.left - parent.left, top: tile.top - parent.top };
  selfTile.setPointerCapture(event.pointerId);
  event.preventDefault();
});
selfTile.addEventListener("pointermove", event => {
  if (selfDrag?.id !== event.pointerId) return;
  const parent = selfTile.parentElement.getBoundingClientRect();
  const left = Math.max(0, Math.min(parent.width - selfTile.offsetWidth, selfDrag.left + event.clientX - selfDrag.x));
  const top = Math.max(0, Math.min(parent.height - selfTile.offsetHeight, selfDrag.top + event.clientY - selfDrag.y));
  selfTile.style.right = selfTile.style.bottom = "auto";
  selfTile.style.left = left + "px";
  selfTile.style.top = top + "px";
});
selfTile.addEventListener("pointerup", () => { selfDrag = undefined; });
selfTile.addEventListener("pointercancel", () => { selfDrag = undefined; });

ui.fullscreen.onclick = async () => {
  try {
    await videoStage.requestFullscreen();
  } catch {
    videoStage.setAttribute("data-expanded", "");
  }
  ui["exit-fullscreen"].focus();
};
ui["exit-fullscreen"].onclick = exitGalleryFullscreen;
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && videoStage.hasAttribute("data-expanded")) exitGalleryFullscreen();
});
videoStage.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement) {
    resetSelfPosition();
    ui.fullscreen.focus();
  }
});

ui.copy.onclick = async () => {
  const session = call;
  if (!session?.admitted) return;
  try {
    await navigator.clipboard.writeText(location.href);
    if (call !== session) return;
    ui["copy-status"].textContent = "Link copied";
    clearTimeout(session.copyTimer);
    session.copyTimer = setTimeout(() => { ui["copy-status"].textContent = ""; }, 2200);
  } catch {
    if (call === session) ui["copy-status"].textContent = "Copy the link from the address bar.";
  }
};
ui.leave.onclick = () => {
  const session = call;
  if (!session) return;
  if (session.host) {
    room = "";
    history.replaceState(null, "", location.pathname);
  }
  end(session, session.host ? "Call ended. Start a new call to get a fresh guest link." : "You left the call.");
  displayName.focus();
};
