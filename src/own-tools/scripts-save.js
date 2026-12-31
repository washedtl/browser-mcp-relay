// scripts_save — the JavaScript and WebAssembly of a page as files, with an
// index that says which script made which (script-recorder.js).

"use strict";

const fsp = require("node:fs/promises");
const path = require("node:path");
const { errorResult, absolutePathArg, writeExclusive } = require("./_tool-args.js");
const { within, address } = require("../network-recorder.js");
const { recorderOf, withScripts, sessionsOf } = require("../script-recorder.js");

const PARALLEL = 16;
const WAIT_MS = 60_000;
const MAX_NAME_CHARS = 60;
const MAX_URL_CHARS = 2_000; // a data: URL is the whole script

/** "007-app.min.js": in the order the page got them, so that the name is free and safe whatever the URL has in it. */
function fileName(number, { kind, url }) {
  const last = kind === "file" || kind === "inline" ? url.split(/[?#]/)[0].split("/").pop() : "";
  const name = last.replace(/\.m?js$/i, "").replace(/[^\w.-]+/g, "_").slice(-MAX_NAME_CHARS);
  return `${String(number).padStart(3, "0")}-${[name, kind !== "file" && kind].filter(Boolean).join("-") || "script"}.${kind === "wasm" ? "wasm" : "js"}`;
}

module.exports = {
  name: "scripts_save",
  description:
    "Save this page's JavaScript and WebAssembly to a folder: files, inline and generated code (eval), of iframes and workers too, with an index.json (file, url, kind, madeBy). " +
    "For code that runs once and for madeBy, call fingerprint_log with action: \"start\" first and open the page in its tab.",
  inputSchema: {
    type: "object",
    properties: { outputDir: { type: "string", description: "Absolute path of a new or empty folder." } },
    required: ["outputDir"],
  },
  async handler(_args, { page, waitMs = WAIT_MS }) {
    const { path: folder, error } = absolutePathArg("scripts_save", "outputDir", _args?.outputDir);
    if (error || !folder) return errorResult(error || "scripts_save: outputDir is required");
    const there = await fsp.readdir(folder).catch((e) => (e.code === "ENOENT" ? [] : e));
    if (there instanceof Error) return errorResult(`scripts_save: can't use ${folder} as a folder: ${there.message}`);
    if (there.length) return errorResult(`scripts_save: ${folder} is not empty; name a new folder`);

    const rows = new Map(); // what makes a script the same as another → its row in the index
    const until = Date.now() + waitMs * 0.9; // so that what is being written then gets done
    const save = (session) => withScripts(page, session, async (scripts) => {
      const rowOf = new Map(); // scriptId → row
      const queue = [];
      for (const s of scripts) {
        const key = JSON.stringify([s.in, s.kind, s.url, s.hash]);
        let row = rows.get(key);
        if (row) row.copies = (row.copies || 1) + 1;
        else {
          rows.set(key, row = { file: fileName(rows.size + 1, s), ...(s.url && s.kind !== "wasm" && { url: address(s.url).slice(0, MAX_URL_CHARS) }), kind: s.kind, ...(s.in && { in: s.in }), madeBy: rowOf.get(s.madeBy) });
          queue.push([s, row]);
        }
        rowOf.set(s.scriptId, row);
      }
      let error;
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        while (queue.length && !error && Date.now() < until) {
          const [{ scriptId }, row] = queue.shift();
          const got = await session.send("Debugger.getScriptSource", { scriptId }).catch(() => null); // no longer in memory
          if (!got) continue;
          const data = got.bytecode ? Buffer.from(got.bytecode, "base64") : Buffer.from(got.scriptSource);
          await writeExclusive(path.join(folder, row.file), data).then((file) => { row.file = path.basename(file); row.bytes = data.length; }, (e) => { error = e; });
        }
      }));
      if (error) throw error;
      if (queue.length) throw new Error(`${queue.length} scripts left when the time was up`);
    });
    let failed;
    const sessions = sessionsOf(page);
    const saved = await Promise.all(sessions.map((s) => within(waitMs, save(s)).then(() => true, (e) => { failed ||= e; return false; })));
    const index = [...rows.values()].filter((r) => r.bytes !== undefined).map((r) => ({ ...r, madeBy: r.madeBy?.bytes === undefined ? undefined : r.madeBy.file }));
    if (!index.length && !saved.includes(true)) return errorResult(`scripts_save: nothing saved: ${failed.message}`);

    await writeExclusive(path.join(folder, "index.json"), `[\n${index.map((r) => JSON.stringify(r)).join(",\n")}\n]\n`);
    const kinds = {};
    for (const r of index) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
    const ended = recorderOf(page)?.endedHere();
    const notes = [
      ended && `Workers or iframes of other sites that have ended, with their code: ${ended} (not in the folder; save while they run).`,
      !recorderOf(page)?.wholePage() ? "The page isn't being recorded from its start: code that ran once may be missing, and what made which is not known. To have both, call fingerprint_log with action: \"start\", open the page in the tab it returns, and save there to another folder."
        : index.some((r) => r.kind === "generated" && !r.madeBy) && "Generated scripts without madeBy, and those made by them, are most likely the relay's own, or code from a setTimeout string: snapshots, execute and other tools run some in the page. For a folder without them, open the page with includeSnapshot: false and save first.",
      saved.includes(false) && `${saved.filter((ok) => !ok).length} of ${sessions.length} frames and workers gave no answer, or not all: ${failed.message}`,
    ].filter(Boolean);
    return { content: [{ type: "text", text: JSON.stringify({ folder, files: index.length, kinds, bytes: index.reduce((sum, r) => sum + r.bytes, 0), ...(notes.length && { note: notes.join(" ") }) }) }] };
  },
};
