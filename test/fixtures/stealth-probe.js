// stealth-probe.js — runs in a page and reports what a bot check could read
// there, posted to /report?label=…. test/stealth.test.js opens it in an
// ordinary Brave and in a relay tab and compares the two reports.

"use strict";

/* global window, document, navigator, chrome, Notification */
/** Anything that makes the browser serialize console arguments (CDP Runtime.enable) runs these getters. */
function consoleLeaks() {
  const hit = {};
  const count = (k) => { hit[k] = (hit[k] || 0) + 1; };
  const old = Error.prepareStackTrace;
  Error.prepareStackTrace = () => { count("prepareStackTrace"); return ""; };
  const thrown = new Error("a");
  delete hit.prepareStackTrace;
  console.debug(thrown);
  Error.prepareStackTrace = old;
  const own = new Error("b");
  Object.defineProperty(own, "stack", { configurable: true, get() { count("stack"); return ""; } });
  console.debug(own);
  const proto = Object.create(Error.prototype);
  Object.defineProperty(proto, "stack", { get() { count("inherited stack"); return ""; } });
  const inherited = new Error("c");
  delete inherited.stack;
  Object.setPrototypeOf(inherited, proto);
  console.debug(inherited);
  return hit;
}

const workerSource = `
  const consoleLeaks = ${consoleLeaks};
  const gl = new OffscreenCanvas(8, 8).getContext("webgl");
  const info = gl && gl.getExtension("WEBGL_debug_renderer_info");
  postMessage({ leaks: consoleLeaks(), webdriver: navigator.webdriver, ua: navigator.userAgent, platform: navigator.platform,
    languages: navigator.languages, cores: navigator.hardwareConcurrency, gpu: info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL) });
  onmessage = () => postMessage(consoleLeaks());
`;

async function facts() {
  const native = (f) => Function.prototype.toString.call(f).includes("[native code]");
  const tag = (o) => Object.prototype.toString.call(o);
  const gl = document.createElement("canvas").getContext("webgl");
  const info = gl && gl.getExtension("WEBGL_debug_renderer_info");
  const permissions = {};
  for (const name of ["notifications", "geolocation", "camera", "clipboard-read"]) {
    const p = await navigator.permissions.query({ name });
    permissions[name] = `${p.state} ${tag(p)}`;
  }
  const webdriver = Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver");
  const frame = document.body.appendChild(document.createElement("iframe"));
  const frameWebdriver = frame.contentWindow.navigator.webdriver;
  frame.remove();
  const worker = new Worker(URL.createObjectURL(new Blob([workerSource])));
  const inWorker = await new Promise((r) => { worker.onmessage = (e) => r(e.data); });
  return {
    webdriver: [navigator.webdriver, webdriver && native(webdriver.get), frameWebdriver],
    leaks: consoleLeaks(),
    worker: inWorker,
    ua: navigator.userAgent,
    uaData: navigator.userAgentData && navigator.userAgentData.toJSON(),
    platform: navigator.platform,
    languages: navigator.languages,
    cores: navigator.hardwareConcurrency,
    memory: navigator.deviceMemory,
    plugins: [tag(navigator.plugins), ...Array.from(navigator.plugins, (p) => p.name)],
    mimeTypes: navigator.mimeTypes.length,
    permissions,
    notification: Notification.permission,
    ownNavigatorProps: Object.getOwnPropertyNames(navigator),
    chrome: Object.getOwnPropertyNames(window.chrome || {}),
    gpu: info && [gl.getParameter(info.UNMASKED_VENDOR_WEBGL), gl.getParameter(info.UNMASKED_RENDERER_WEBGL)],
    native: [navigator.permissions.query, WebGLRenderingContext.prototype.getParameter, AudioBuffer.prototype.getChannelData, Function.prototype.toString].map(native),
    globals: Object.getOwnPropertyNames(window).sort(),
  };
}

window.consoleLeaks = consoleLeaks;
// names Playwright's scripts would look up on the page's own window
window.lookedUp = [];
for (const name of ["__pwClock", "__playwright__binding__", "__pwInitScripts"]) {
  Object.defineProperty(window, name, { configurable: true, enumerable: false, get() { window.lookedUp.push(name); return undefined; } });
}
addEventListener("__playwright_mark_target__", () => window.lookedUp.push("__playwright_mark_target__"), true);

window.input = [];
for (const type of ["mousemove", "mousedown", "mouseup", "click", "keydown", "keyup", "input", "wheel"]) {
  addEventListener(type, (e) => window.input.push({
    type, at: e.timeStamp, trusted: e.isTrusted, x: e.clientX, y: e.clientY, key: e.key, code: e.code, shift: e.shiftKey,
    data: e.data, inputType: e.inputType, dy: e.deltaY, value: e.target && e.target.value,
  }), { capture: true, passive: true });
}

addEventListener("load", async () => {
  const label = new URLSearchParams(location.search).get("label");
  if (!label) return;
  let report;
  try { report = await facts(); } catch (e) { report = { failed: String(e && e.stack) }; }
  await fetch(`/report?label=${label}`, { method: "POST", body: JSON.stringify(report) });
});
