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
  WebAssembly: ["instantiate", "instantiateStreaming", "compile", "compileStreaming"], // scripts_save can't tell who loads a module so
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
 *   ours   what the names of our own scripts begin with
 *   most   how many calls in one go there are before Brave has to stop, see note()
 *   functions  what collect() found
 * Runs as source text, like collect(), and before the site's first script. A
 * site can replace whatever the browser has, or have itself told when it is
 * used: what is needed later is taken along here, and later code does without
 * await, for…of and the like, which look things up.
 */
function notebook(own, secret, ours, most, functions) {
  const { apply, defineProperty, deleteProperty, getOwnPropertyDescriptor, getPrototypeOf, setPrototypeOf } = Reflect;
  const { freeze } = Object;
  const { stringify } = JSON;
  const { startsWith } = String.prototype;
  const BrowserError = Error;
  const BrowserPromise = Promise;
  const { then } = BrowserPromise.prototype;
  const place = globalThis.parent ? location : new Date(); // Brave crashes at a worker's location before the worker has started
  const { toString, getYear = toString } = place;
  const { document } = globalThis; // none in a worker
  const rootOf = document && getOwnPropertyDescriptor(Document.prototype, "documentElement").get;
  const property = (value) => ({ __proto__: null, value, configurable: true, writable: true });
  const theSites = property((_, sites) => sites);
  const enough = property(20);
  /** Can be waited for without a look at Promise.prototype. */
  const unseen = (promise) => defineProperty(promise, "constructor", property()) && defineProperty(promise, "then", property(then)) && promise;
  let from; // the session listened to, see watched()
  let notes = { __proto__: null };
  let calls = 0; // since take()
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
      if (name && apply(startsWith, name, [ours])) continue;
      const hash = apply(getScriptHash, sites[i], []);
      if (hash) return hash;
      const origin = name || apply(getEvalOrigin, sites[i], []);
      if (origin) return `@${origin}`; // else a function of the browser's own
    }
    return "";
  }

  /** Whether that was the last call to go through for now. */
  const count = () => (calls = (calls + 1) % most) === 0;
  let write = (name) => {
    const key = `${name}\n${caller()}`;
    notes[key] = (notes[key] || 0) + 1;
    some = true;
    if (tell) tell();
    return count();
  };
  // An iframe of the same origin writes in the notebook of its parent, as a page may take the functions of one
  // it makes for that and remove it at once. The breakpoint on location.toString, which no page can replace,
  // runs in the parent and hands it over.
  try {
    const { parent } = globalThis;
    if (parent && parent !== globalThis) apply(parent.location.toString, parent.location, [secret, (its) => { write = its; }]);
  } catch {} // of another origin

  const take = () => {
    tell = undefined;
    const all = stringify(notes);
    notes = { __proto__: null };
    calls = 0;
    some = false;
    return all;
  };
  return freeze({
    /**
     * The condition of each breakpoint. It is true, which stops the page for a
     * moment, only in a long loop: Node hears of the calls when the script is
     * done or stopped, and can then take the breakpoint away.
     */
    note(name, session, said, receive) {
      if (!from || (!name && session === own)) from = session;
      if (name) return session === from && write(name);
      if (said === secret) receive(write);
      return count();
    },
    /**
     * Whether the breakpoints are set, by whichever session. Those of one
     * process each set their own on the same functions: one of them counts,
     * our own if it has done so.
     */
    watched() {
      from = undefined;
      apply(getYear, place, []);
      return !!from;
    },
    /** What to watch; last what watched() calls: when that is noted, the others are too. */
    functions: { __proto__: null, ...functions, "": getYear },
    url: globalThis.parent && location.href,
    /** Whether nothing of the document has arrived yet. */
    empty: () => !apply(rootOf, document, []),
    /** What was noted since the last time: {"Navigator.webdriver\n<caller()>": times}, as JSON. */
    take,
    /** The same, as soon as there is something. */
    next() {
      const noted = unseen(new BrowserPromise((resolve) => { if (some) resolve(); else tell = resolve; }));
      return unseen(apply(then, noted, [take]));
    },
  });
}

module.exports = { READS, collect, notebook };
