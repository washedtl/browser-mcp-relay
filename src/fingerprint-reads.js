// fingerprint-reads.js — what fingerprint_log watches: the features of a
// browser that tell one browser, computer or automation tool from another.
// A "*" stands for every property of that interface; names are looked up on
// its prototype, else on the interface itself (a static method).
// test/script-recorder.test.js fails when Brave no longer has one of them.

"use strict";

const READS = {
  Navigator: ["*", "getGamepads", "javaEnabled"],
  WorkerNavigator: ["*"],
  NavigatorUAData: ["*", "getHighEntropyValues", "toJSON"],
  Screen: ["*"],
  ScreenOrientation: ["angle", "type"],
  Window: ["outerWidth", "outerHeight", "innerWidth", "innerHeight", "screenX", "screenY", "devicePixelRatio", "matchMedia"],
  Document: ["hidden", "visibilityState", "hasFocus", "cookie"],
  PluginArray: ["length", "item", "namedItem"],
  MimeTypeArray: ["length", "item", "namedItem"],
  Permissions: ["query"],
  Notification: ["permission"],
  MediaDevices: ["enumerateDevices", "getSupportedConstraints"],
  MediaCapabilities: ["decodingInfo"],
  MediaSource: ["isTypeSupported"],
  MediaRecorder: ["isTypeSupported"],
  HTMLMediaElement: ["canPlayType"],
  SpeechSynthesis: ["getVoices"],
  StorageManager: ["estimate", "persisted"],
  NetworkInformation: ["*"],
  Performance: ["memory"],
  FontFaceSet: ["check", "load"],
  RTCPeerConnection: ["createOffer", "createDataChannel"],
  GPU: ["requestAdapter"],
  HTMLCanvasElement: ["getContext", "toDataURL", "toBlob"],
  OffscreenCanvas: ["getContext", "convertToBlob"],
  CanvasRenderingContext2D: ["getImageData", "measureText", "fillText", "isPointInPath"],
  OffscreenCanvasRenderingContext2D: ["getImageData", "measureText", "fillText"],
  WebGLRenderingContext: ["getParameter", "getExtension", "getSupportedExtensions", "getShaderPrecisionFormat", "getContextAttributes", "readPixels"],
  WebGL2RenderingContext: ["getParameter", "getExtension", "getSupportedExtensions", "getShaderPrecisionFormat", "getContextAttributes", "readPixels"],
  OfflineAudioContext: ["startRendering"],
  BaseAudioContext: ["sampleRate", "createOscillator", "createDynamicsCompressor", "createAnalyser"],
  AudioContext: ["baseLatency", "outputLatency"],
  AudioBuffer: ["getChannelData", "copyFromChannel"],
  AnalyserNode: ["getFloatFrequencyData", "getByteFrequencyData"],
  // built into JavaScript: each document has its own copy of these
  "Intl.DateTimeFormat": ["resolvedOptions"],
  "Intl.NumberFormat": ["resolvedOptions"],
  Date: ["getTimezoneOffset"],
  Function: ["toString"],
  console: ["debug"], // a trap that notices developer tools
};

/**
 * {functions: {"Navigator.webdriver": its getter, "Permissions.query()": …}, missing: names}.
 * Runs in the page, as source text: nothing from outside its own body.
 */
function collect(reads) {
  const functions = {};
  const missing = [];
  for (const [name, members] of Object.entries(reads)) {
    const owner = name.split(".").reduce((o, key) => o?.[key], globalThis);
    if (!owner) {
      missing.push(name);
      continue;
    }
    const homes = name === "Window" ? [globalThis] : [owner.prototype, owner].filter(Boolean);
    const names = members.flatMap((m) => (m === "*" ? Object.keys(Object.getOwnPropertyDescriptors(homes[0])) : m));
    for (const member of names) {
      const found = homes.map((h) => Object.getOwnPropertyDescriptor(h, member)).find(Boolean);
      if (found?.get) functions[`${name}.${member}`] = found.get;
      else if (members.includes(member) && typeof found?.value === "function") functions[`${name}.${member}()`] = found.value;
      else if (members.includes(member)) missing.push(`${name}.${member}`);
    }
  }
  return { functions, missing };
}

module.exports = { READS, collect };
