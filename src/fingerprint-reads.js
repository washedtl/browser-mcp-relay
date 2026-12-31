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
  // built into JavaScript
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

/**
 * Keeps, in the page, which function was called from which script. Each
 * breakpoint has a call of note() as its condition, which is false: Brave goes
 * on without stopping.
 *   own    the number of the session that made this notebook and sets breakpoints
 *   secret what one of our notebooks says to another, and no page can know
 *   names  of our own scripts
 * Runs as source text, like collect(), and before the site's first script: what
 * it needs later it takes along, as a site can replace all of it.
 */
function notebook(own, secret, names) {
  const { apply, defineProperty, deleteProperty, getOwnPropertyDescriptor, getPrototypeOf, setPrototypeOf } = Reflect;
  const { stringify } = JSON;
  const BrowserError = Error;
  const BrowserPromise = Promise;
  const place = globalThis.parent ? location : new Date(); // Brave crashes at a worker's location before the worker has started
  const { toString, getYear = toString } = place;
  const property = (value) => ({ __proto__: null, value, configurable: true, writable: true });
  const theSites = property((_, sites) => sites);
  const enough = property(20);
  let from; // the session listened to: those of one process each set a breakpoint of their own on the same function
  let notes = { __proto__: null };
  let some = false;
  let tell;

  const swap = (name, descriptor) => {
    const was = getOwnPropertyDescriptor(BrowserError, name);
    return defineProperty(BrowserError, name, descriptor) && (() => (was ? setPrototypeOf(was, null) && defineProperty(BrowserError, name, was) : deleteProperty(BrowserError, name)));
  };
  /** The stack's call sites, without a hook of the site's running; none when the site has locked Error. */
  function callSites() {
    const hookBack = swap("prepareStackTrace", theSites);
    if (!hookBack) return [];
    const limitBack = swap("stackTraceLimit", enough);
    try {
      return new BrowserError().stack;
    } finally {
      if (limitBack) limitBack();
      hookBack();
    }
  }
  const { getScriptHash, getScriptNameOrSourceURL, getEvalOrigin } = getPrototypeOf(callSites()[0]);
  /** The script that called: its hash, for one from another site "@" and its name or where it was generated, "" when neither can be told. */
  function caller() {
    const sites = callSites();
    for (let i = 0; i < sites.length; i++) {
      const name = apply(getScriptNameOrSourceURL, sites[i], []);
      if (name === names[0] || name === names[1]) continue; // ours
      const hash = apply(getScriptHash, sites[i], []);
      if (hash) return hash;
      const origin = name || apply(getEvalOrigin, sites[i], []);
      if (origin) return `@${origin}`; // else a function of the browser's own
    }
    return "";
  }

  let write = (name) => {
    const key = `${name}\n${caller()}`;
    notes[key] = (notes[key] || 0) + 1;
    some = true;
    if (tell) tell();
  };
  // An iframe of the same origin writes in the notebook of its parent, as a page may take the functions of one
  // it makes for that and remove it at once. The breakpoint on location.toString, which no page can replace,
  // runs in the parent and hands it over.
  let parents = false;
  try {
    const { parent } = globalThis;
    if (parent && parent !== globalThis) apply(parent.location.toString, parent.location, [secret, (its) => { write = its; parents = true; }]);
  } catch {} // of another origin

  const take = () => {
    const all = stringify(notes);
    notes = { __proto__: null };
    some = false;
    return all;
  };
  return {
    note(name, session, said, receive) {
      if (session !== from) {
        if (from === own || (from && session !== own)) return false;
        from = session;
      }
      if (name) write(name);
      else if (said === secret) receive(write);
      return false;
    },
    /** Whether the breakpoints are set, by whichever session. */
    watched() {
      from = undefined;
      apply(getYear, place, []);
      return !!from;
    },
    /** Whether it is all in the parent's. */
    parents,
    /** What was noted since the last time: {"Navigator.webdriver\n<caller()>": times}, as JSON. */
    take,
    /** The same, as soon as there is something. */
    async next() {
      if (!some) await new BrowserPromise((resolve) => { tell = resolve; });
      tell = undefined;
      return take();
    },
  };
}

module.exports = { READS, collect, notebook };
