export const videoProfiles = {
  "4k": { width: 3840, height: 2160, maxBitrate: 24000000 },
  low: { width: 1920, height: 1080, maxBitrate: 4500000 },
};

function deviceConstraint(deviceId) {
  return deviceId ? { deviceId: { exact: deviceId } } : true;
}

export async function preferWidescreen(track, profile) {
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

export async function capture(inputs, profile) {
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

export function mediaError(error, subject) {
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

export async function refreshDeviceMenus(ui, canSelectSpeaker) {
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
}
