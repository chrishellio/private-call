import { isVideoId } from "./signaling.mjs";

export function youtubeVideoId(input) {
  let url;
  try { url = new URL(input); } catch { return null; }
  if (!["https:", "http:"].includes(url.protocol)) return null;
  let id;
  const [page, segment] = url.pathname.split("/").filter(Boolean);
  if (url.hostname === "youtu.be") id = page;
  if (["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname)) {
    if (page === "watch") id = url.searchParams.get("v");
    if (["shorts", "embed", "live"].includes(page)) id = segment;
  }
  return isVideoId(id) ? id : null;
}

let youtubeApi;
function loadYoutube() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (!youtubeApi) {
    youtubeApi = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      const fail = () => {
        clearTimeout(timeout);
        script.remove();
        reject(new Error("YouTube could not be loaded."));
      };
      const timeout = setTimeout(fail, 12000);
      window.onYouTubeIframeAPIReady = () => {
        clearTimeout(timeout);
        resolve(window.YT);
      };
      script.onerror = fail;
      script.src = "https://www.youtube.com/iframe_api";
      document.head.append(script);
    }).catch(error => {
      youtubeApi = undefined;
      throw error;
    });
  }
  return youtubeApi;
}

function formatTime(seconds) {
  const whole = Math.floor(Math.max(0, seconds));
  const minutes = Math.floor(whole / 60);
  return minutes + ":" + String(whole % 60).padStart(2, "0");
}

export function createWatch(ui, stage, send, openFullscreen, onWatchModeChange = () => {}, diagnostic = () => {}) {
  const panel = ui["watch-panel"];
  const container = ui["watch-player"];
  const status = ui["watch-status"];
  const play = ui["watch-play"];
  const surface = ui["watch-surface"];
  const settings = ui["watch-settings"];
  const settingsButton = ui["watch-settings-open"];
  const nativeSettings = ui["watch-native-settings"];
  const settingsDone = ui["watch-settings-done"];
  const speed = ui["watch-speed"];
  const retry = ui["watch-retry"];
  const dialog = ui["watch-dialog"];
  const input = ui["watch-url"];
  let state;
  let player;
  let ready;
  let playerError;
  let playerReadyTimer;
  let muted = false;
  let blocked;
  let pendingPlayback;
  let expectedPlayerState;
  let playerGeneration = 0;
  let nextAutomaticRetry = 0;
  let bufferingSince;
  let lastCorrection = -Infinity;
  const seek = ui["watch-seek"];
  const volume = ui["watch-volume"];
  const seekNotice = ui["watch-seek-notice"];
  let timelineTimer;
  let noticeTimer;
  let syncTimer;
  let controlsTimer;
  let syncRequestId = 0;
  const syncSent = new Map();
  const syncStatus = ui["watch-sync-status"];
  let drag;
  let resize;
  let tileLayer = 5;
  let draggingSeek = false;
  const controls = panel.querySelector(".watch-controls");

  function showControls() {
    if (panel.hidden) return;
    clearTimeout(controlsTimer);
    controls.classList.remove("is-idle");
    controls.inert = false;
    panel.removeAttribute("data-controls-idle");
    if (playerError) return;
    controlsTimer = setTimeout(() => {
      if ((controls.contains(document.activeElement) && document.activeElement.matches(":focus-visible")) || draggingSeek) {
        showControls();
        return;
      }
      controls.classList.add("is-idle");
      controls.inert = true;
      panel.setAttribute("data-controls-idle", "");
    }, 3500);
  }

  stage.addEventListener("pointermove", event => {
    const bounds = controls.getBoundingClientRect();
    const margin = 48;
    const nearControls = event.clientX >= bounds.left - margin && event.clientX <= bounds.right + margin &&
      event.clientY >= bounds.top - margin && event.clientY <= bounds.bottom + margin;
    if (nearControls) showControls();
  });
  stage.addEventListener("pointerdown", showControls);
  stage.addEventListener("focusin", showControls);
  document.addEventListener("keydown", showControls);

  function showTimeline(position) {
    ui["watch-elapsed"].textContent = formatTime(position);
    seek.setAttribute("aria-valuetext", formatTime(position));
  }

  function updateTimeline() {
    const duration = ready ? player.getDuration() : 0;
    seek.disabled = !Number.isFinite(duration) || duration <= 0;
    seek.max = String(Math.max(1, Math.ceil(duration || 0)));
    ui["watch-duration"].textContent = formatTime(duration || 0);
    if (draggingSeek) return;
    const position = ready ? Math.min(duration || 0, player.getCurrentTime() || 0) : 0;
    seek.value = String(Math.round(position));
    showTimeline(position);
  }

  seek.onpointerdown = () => { draggingSeek = true; };
  seek.onpointercancel = () => { draggingSeek = false; };
  window.addEventListener("pointerup", () => { draggingSeek = false; });
  seek.oninput = () => showTimeline(Number(seek.value));
  seek.onchange = () => {
    draggingSeek = false;
    if (state && ready) send({ type: "watch-command", action: "seek", id: state.id, position: Number(seek.value) });
  };
  volume.oninput = () => {
    if (ready) usePlayer(() => player.setVolume(Number(volume.value)));
  };

  function setTileMinimized(button, minimized) {
    button.closest(".participant").toggleAttribute("data-watch-minimized", minimized);
    button.setAttribute("aria-pressed", String(minimized));
    const label = minimized ? "Restore camera tile" : "Minimize camera tile";
    button.title = label;
    button.setAttribute("aria-label", label);
  }

  function setResizeCorner(tile) {
    const tileBox = tile.getBoundingClientRect();
    const stageBox = stage.getBoundingClientRect();
    const vertical = tileBox.top + tileBox.height / 2 > stageBox.top + stageBox.height / 2 ? "top" : "bottom";
    const horizontal = tileBox.left + tileBox.width / 2 > stageBox.left + stageBox.width / 2 ? "left" : "right";
    tile.dataset.resizeCorner = `${vertical}-${horizontal}`;
  }

  function layoutTiles() {
    if (!state) return;
    const bounds = stage.getBoundingClientRect();
    for (const tile of stage.querySelectorAll(".video-tiles > .participant:not([hidden])")) {
      if (tile.style.width && tile.offsetWidth > bounds.width - 16) {
        tile.style.width = Math.max(64, bounds.width - 16) + "px";
      }
      if (tile.style.left) tile.style.left = Math.max(0, Math.min(bounds.width - tile.offsetWidth, parseFloat(tile.style.left))) + "px";
      if (tile.style.top) tile.style.top = Math.max(0, Math.min(bounds.height - tile.offsetHeight, parseFloat(tile.style.top))) + "px";
      setResizeCorner(tile);
    }
  }

  window.addEventListener("resize", layoutTiles);
  stage.addEventListener("fullscreenchange", layoutTiles);

  stage.addEventListener("pointerdown", event => {
    const tile = event.target.closest(".video-tiles > .participant");
    if (!state || !tile || !event.target.closest("figcaption") || event.target.closest("button, input")) return;
    const rect = tile.getBoundingClientRect();
    const bounds = stage.getBoundingClientRect();
    drag = { tile, id: event.pointerId, startX: event.clientX, startY: event.clientY,
      left: rect.left - bounds.left, top: rect.top - bounds.top };
    tile.style.zIndex = String(++tileLayer);
    tile.setPointerCapture(event.pointerId);
  });
  stage.addEventListener("pointermove", event => {
    if (!drag || drag.id !== event.pointerId) return;
    const { tile } = drag;
    const left = Math.max(0, Math.min(stage.clientWidth - tile.offsetWidth, drag.left + event.clientX - drag.startX));
    const top = Math.max(0, Math.min(stage.clientHeight - tile.offsetHeight, drag.top + event.clientY - drag.startY));
    tile.style.left = left + "px";
    tile.style.top = top + "px";
    tile.style.right = tile.style.bottom = "auto";
  });
  stage.addEventListener("pointerup", event => {
    if (drag?.id === event.pointerId) {
      setResizeCorner(drag.tile);
      drag = undefined;
    }
  });
  stage.addEventListener("lostpointercapture", () => { drag = resize = undefined; });

  stage.addEventListener("pointerdown", event => {
    const handle = event.target.closest(".watch-tile-resize");
    if (!state || !handle || !event.isPrimary || event.button !== 0) return;
    const tile = handle.closest(".participant");
    if (tile.hasAttribute("data-watch-minimized")) return;
    setResizeCorner(tile);
    const box = tile.getBoundingClientRect();
    const bounds = stage.getBoundingClientRect();
    const corner = tile.dataset.resizeCorner;
    const xDirection = corner.endsWith("right") ? 1 : -1;
    const yDirection = corner.startsWith("bottom") ? 1 : -1;
    resize = {
      tile, id: event.pointerId, x: event.clientX, y: event.clientY,
      width: box.width, ratio: box.height / box.width, xDirection, yDirection,
      anchorX: (xDirection > 0 ? box.left : box.right) - bounds.left,
      anchorY: (yDirection > 0 ? box.top : box.bottom) - bounds.top,
    };
    tile.style.zIndex = String(++tileLayer);
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  stage.addEventListener("pointermove", event => {
    if (resize?.id !== event.pointerId) return;
    const bounds = stage.getBoundingClientRect();
    const horizontal = resize.xDirection * (event.clientX - resize.x);
    const vertical = resize.yDirection * (event.clientY - resize.y) / resize.ratio;
    const change = Math.abs(horizontal) >= Math.abs(vertical) ? horizontal : vertical;
    const horizontalLimit = resize.xDirection > 0 ? bounds.width - resize.anchorX - 8 : resize.anchorX - 8;
    const verticalLimit = (resize.yDirection > 0 ? bounds.height - resize.anchorY - 8 : resize.anchorY - 8) / resize.ratio;
    const maximum = Math.max(64, Math.min(horizontalLimit, verticalLimit));
    const minimum = Math.min(resize.width, 96, maximum);
    const width = Math.round(Math.max(minimum, Math.min(maximum, resize.width + change)));
    resize.tile.style.width = width + "px";
    const height = resize.tile.getBoundingClientRect().height;
    resize.tile.style.right = resize.tile.style.bottom = "auto";
    resize.tile.style.left = (resize.xDirection > 0 ? resize.anchorX : resize.anchorX - width) + "px";
    resize.tile.style.top = (resize.yDirection > 0 ? resize.anchorY : resize.anchorY - height) + "px";
  });
  stage.addEventListener("pointerup", event => { if (resize?.id === event.pointerId) resize = undefined; });
  stage.addEventListener("pointercancel", event => { if (resize?.id === event.pointerId) resize = undefined; });

  stage.addEventListener("click", event => {
    const button = event.target.closest(".watch-tile-toggle");
    if (button) setTileMinimized(button, button.getAttribute("aria-pressed") !== "true");
  });

  function reset() {
    const wasWatching = stage.hasAttribute("data-watching");
    state = undefined;
    pendingPlayback = undefined;
    expectedPlayerState = undefined;
    if (settings.matches(":popover-open")) settings.hidePopover();
    setNativeControls(false);
    settingsButton.hidden = true;
    speed.replaceChildren();
    speed.disabled = nativeSettings.disabled = true;
    disposePlayer();
    nextAutomaticRetry = 0;
    retry.hidden = true;
    playerError = undefined;
    clearTimeout(controlsTimer);
    controls.classList.remove("is-idle");
    controls.inert = false;
    panel.removeAttribute("data-controls-idle");
    syncSent.clear();
    syncStatus.textContent = "Synchronizing…";
    for (const tile of stage.querySelectorAll(".video-tiles > .participant")) {
      tile.style.left = tile.style.top = tile.style.right = tile.style.bottom = tile.style.width = tile.style.zIndex = "";
      delete tile.dataset.resizeCorner;
    }
    clearTimeout(noticeTimer);
    seekNotice.textContent = "";
    draggingSeek = false;
    updateTimeline();
    panel.hidden = true;
    stage.removeAttribute("data-watching");
    if (wasWatching) onWatchModeChange(false);
    for (const button of stage.querySelectorAll("[data-watch-minimized] .watch-tile-toggle")) {
      setTileMinimized(button, false);
    }
    if (dialog.open) dialog.close();
  }

  function disposePlayer() {
    playerGeneration++;
    ready = blocked = false;
    expectedPlayerState = undefined;
    bufferingSince = undefined;
    lastCorrection = -Infinity;
    clearTimeout(playerReadyTimer);
    clearInterval(timelineTimer);
    clearInterval(syncTimer);
    const previous = player;
    player = undefined;
    try {
      previous?.destroy();
    } catch {
      diagnostic("watch-player-dispose-failed");
    }
    container.replaceChildren();
  }

  function usePlayer(operation) {
    try {
      operation();
    } catch {
      failPlayer("Your YouTube player stopped responding.", "api", true);
    }
  }

  function targetPosition() {
    return state.position + (state.playing ? (performance.now() - state.receivedAt) / 1000 * (state.rate ?? 1) : 0);
  }

  function updatePlayButton() {
    const action = state?.playing && !blocked ? "pause" : "play";
    const label = blocked && state?.playing ? "Enable video playback here"
      : action === "pause" ? "Pause video for everyone" : "Play video for everyone";
    play.dataset.action = action;
    for (const button of [play, surface]) {
      button.setAttribute("aria-label", label);
      button.title = label;
    }
  }

  function sync(forceSeek = false) {
    play.disabled = !ready;
    updatePlayButton();
    if (!ready) return;
    usePlayer(() => syncPlayer(forceSeek));
  }

  function syncPlayer(forceSeek) {
    const rate = state.rate ?? 1;
    const availableRates = player.getAvailablePlaybackRates?.();
    const rates = Array.isArray(availableRates) && availableRates.length ? availableRates.map(String) : ["1"];
    if (rates.join() !== Array.from(speed.options, option => option.value).join()) {
      speed.replaceChildren(...rates.map(value => new Option(value + "×", value)));
    }
    const rateSupported = rates.includes(String(rate));
    speed.value = String(rateSupported ? rate : player.getPlaybackRate?.() ?? 1);
    speed.disabled = rates.length < 2;
    if (rateSupported && player.getPlaybackRate?.() !== rate) player.setPlaybackRate?.(rate);
    const target = targetPosition();
    const drift = Math.abs(player.getCurrentTime() - target);
    syncStatus.textContent = blocked ? "Playback needs a click"
      : !rateSupported ? "Shared playback speed unavailable here"
      : drift > 1.5 ? "Synchronizing…" : "In sync";
    const playerState = player.getPlayerState();
    const buffering = state.playing && playerState === 3 && !blocked;
    const now = performance.now();
    if (buffering && !document.hidden) {
      bufferingSince ??= now;
      if (now - bufferingSince >= 15000) {
        failPlayer("Your YouTube player is stuck buffering.", "buffering", true);
        return;
      }
    } else {
      bufferingSince = undefined;
    }
    if (forceSeek || (!buffering && !blocked && drift > 1.5 && now - lastCorrection >= 3000)) {
      lastCorrection = now;
      player.seekTo(target, true);
    }
    if (state.playing && playerState !== 1 && !buffering && !blocked) {
      expectedPlayerState = 1;
      player.playVideo();
    } else if (!state.playing && (playerState === 1 || playerState === 3)) {
      expectedPlayerState = 2;
      player.pauseVideo();
    }
  }

  async function receive(next, seekBy, requestId) {
    const sentAt = syncSent.get(requestId);
    if (sentAt !== undefined) syncSent.delete(requestId);
    if (!next) {
      reset();
      return;
    }
    const same = state?.id === next.id;
    if (same && next.revision < state.revision) return;
    if (same && pendingPlayback) {
      if (next.revision <= pendingPlayback.revision && performance.now() < pendingPlayback.expiresAt) return;
      pendingPlayback = undefined;
    }
    const rewound = same && state.playing && !next.playing && next.position === 0;
    if (!same) reset();
    state = { ...next, receivedAt: sentAt === undefined ? performance.now() : (sentAt + performance.now()) / 2 };
    if (same) {
      if (!state.playing) {
        blocked = false;
        if (ready) status.textContent = "";
      }
      if (seekBy) {
        seekNotice.textContent = seekBy + " jumped to " + formatTime(state.position);
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => { seekNotice.textContent = ""; }, 3500);
      }
      sync(Boolean(seekBy) || rewound);
      return;
    }
    panel.hidden = false;
    settingsButton.hidden = false;
    stage.setAttribute("data-watching", "");
    onWatchModeChange(true);
    layoutTiles();
    showControls();
    await loadPlayer();
  }

  async function loadPlayer(message = "Loading YouTube…") {
    disposePlayer();
    const generation = playerGeneration;
    const { videoId } = state;
    playerError = undefined;
    retry.hidden = true;
    status.textContent = message;
    syncStatus.textContent = "Synchronizing…";
    sync();
    try {
      const YT = await loadYoutube();
      if (generation !== playerGeneration) return;
      const frame = document.createElement("iframe");
      const params = new URLSearchParams({ enablejsapi: "1", origin: location.origin, playsinline: "1", controls: "1", disablekb: "1", fs: "0" });
      frame.src = "https://www.youtube.com/embed/" + videoId + "?" + params;
      frame.title = "Shared YouTube video";
      frame.allow = "autoplay; encrypted-media";
      frame.referrerPolicy = "strict-origin-when-cross-origin";
      container.replaceChildren(frame);
      playerReadyTimer = setTimeout(() => {
        if (generation === playerGeneration) failPlayer("YouTube took too long to load.", "timeout");
      }, 12000);
      player = new YT.Player(frame, { events: {
        onReady() {
          if (generation !== playerGeneration || ready) return;
          clearTimeout(playerReadyTimer);
          ready = true;
          usePlayer(() => initializePlayer());
        },
        onAutoplayBlocked() {
          if (generation !== playerGeneration || !state.playing) return;
          blocked = true;
          updatePlayButton();
          status.textContent = "Your browser requires a click to play this video.";
        },
        onStateChange(event) {
          if (generation !== playerGeneration || !ready) return;
          usePlayer(() => handlePlayerState(event.data, YT.PlayerState));
        },
        onError(event) {
          if (generation !== playerGeneration) return;
          failPlayer("This video can’t play here. Try a different YouTube link.", event?.data, event?.data === 5);
        },
      }});
    } catch {
      if (generation === playerGeneration) failPlayer("YouTube couldn’t load.", "load");
    }
  }

  function requestSync() {
    if (!state || document.hidden) return;
    const requestId = ++syncRequestId;
    syncSent.set(requestId, performance.now());
    if (!send({ type: "watch-sync", requestId })) syncSent.delete(requestId);
    if (syncSent.size > 8) syncSent.delete(syncSent.keys().next().value);
  }

  document.addEventListener("visibilitychange", requestSync);

  function initializePlayer() {
    nativeSettings.disabled = false;
    player.setVolume(Number(volume.value));
    if (muted) player.mute();
    updateTimeline();
    timelineTimer = setInterval(() => {
      if (ready) usePlayer(updateTimeline);
      if (state) sync();
    }, 1000);
    syncTimer = setInterval(() => {
      if (state?.playing) requestSync();
    }, 10_000);
    status.textContent = "";
    sync(true);
  }

  function handlePlayerState(playerState, states) {
    if (playerState === states.PLAYING || playerState === states.PAUSED) {
      const playing = playerState === states.PLAYING;
      if (playerState === expectedPlayerState) {
        expectedPlayerState = undefined;
        if (state.playing !== playing) return sync();
      } else if (state.playing !== playing) {
        requestPlayback(playing ? "play" : "pause", true);
      }
    }
    if (playerState === states.PLAYING) {
      blocked = false;
      status.textContent = "";
      updatePlayButton();
    } else if (playerState === states.ENDED && state.playing) {
      send({ type: "watch-command", action: "ended", id: state.id, revision: state.revision });
    }
  }

  function failPlayer(message, reason, recover = false) {
    diagnostic("watch-player-failed", { reason });
    setNativeControls(false);
    speed.disabled = nativeSettings.disabled = true;
    const now = performance.now();
    if (recover && now >= nextAutomaticRetry) {
      nextAutomaticRetry = now + 60000;
      loadPlayer("Reconnecting your YouTube player…");
      return;
    }
    disposePlayer();
    playerError = message;
    retry.hidden = false;
    status.textContent = playerError;
    syncStatus.textContent = "Playback unavailable";
    updateTimeline();
    sync();
    showControls();
  }

  retry.onclick = () => {
    nextAutomaticRetry = 0;
    loadPlayer();
  };

  input.oninput = () => input.setCustomValidity("");
  ui["watch-open"].onclick = () => dialog.showModal();
  ui["watch-cancel"].onclick = () => dialog.close();
  ui["watch-form"].onsubmit = event => {
    event.preventDefault();
    const videoId = youtubeVideoId(input.value);
    if (!videoId) {
      input.setCustomValidity("Enter a link to a YouTube video.");
      input.reportValidity();
      return;
    }
    if (send({ type: "watch-command", action: "share", videoId })) {
      dialog.close();
      if (document.fullscreenElement !== stage && !stage.hasAttribute("data-expanded")) openFullscreen();
    }
  };
  function requestPlayback(action, fromPlayer = false) {
    const position = player.getCurrentTime();
    if (!send({ type: "watch-command", action, id: state.id })) return;
    pendingPlayback = { revision: state.revision, expiresAt: performance.now() + 3500 };
    state = { ...state, playing: action === "play", position, receivedAt: performance.now() };
    if (!fromPlayer) {
      expectedPlayerState = state.playing ? 1 : 2;
      if (state.playing) player.playVideo();
      else player.pauseVideo();
    }
    updatePlayButton();
  }
  function togglePlayback() {
    if (!ready || !state) return;
    if (blocked && state.playing) {
      blocked = false;
      expectedPlayerState = 1;
      player.playVideo();
      updatePlayButton();
      return;
    }
    requestPlayback(state.playing ? "pause" : "play");
  }
  play.onclick = () => usePlayer(togglePlayback);
  surface.onclick = play.onclick;
  function setNativeControls(open) {
    stage.toggleAttribute("data-native-watch-controls", open);
    settingsButton.hidden = open || !state;
    settingsDone.hidden = ui["watch-settings-help"].hidden = !open;
    surface.hidden = controls.hidden = open;
    if (!open) showControls();
  }
  nativeSettings.onclick = () => {
    settings.hidePopover();
    setNativeControls(true);
    settingsDone.focus();
  };
  settingsDone.onclick = () => {
    setNativeControls(false);
    settingsButton.focus();
  };
  speed.onchange = () => {
    if (ready) send({ type: "watch-command", action: "rate", id: state.id, rate: Number(speed.value) });
  };
  ui["watch-stop"].onclick = () => {
    if (state) send({ type: "watch-command", action: "stop", id: state.id });
  };
  function setMuted(value) {
    muted = value;
    if (ready) usePlayer(() => {
      if (muted) player.mute();
      else player.unMute();
    });
  }
  return { receive, reset, setMuted, layoutTiles };
}
