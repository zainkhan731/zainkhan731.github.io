/* Talib Jan - phone-to-phone sync bridge.
   Transport: ntfy.sh (free, no account) + AES-GCM encryption.
   The app's sync engine talks to /sync/operations; this bridge answers those
   calls locally and moves the operations between phones through ntfy topics. */
(function (global) {
  "use strict";

  var CFG = global.TSS_SYNC_CONFIG || {};
  var BASE = String(CFG.ntfyUrl || "https://ntfy.sh").replace(/\/+$/, "");
  var TOPIC = CFG.topic || "";
  var KEY_B64 = CFG.key || "";

  var LS_STATE = "tss_sync_state_v1";
  var MAX_OPS = 3000;
  var MAX_SEEN = 8000;
  var CHUNK_BYTES = 1800;
  var MSG_LIMIT = 3800;

  var webcrypto = global.crypto && global.crypto.subtle
    ? global.crypto
    : (typeof require === "function" ? require("node:crypto").webcrypto : null);
  var subtle = webcrypto ? webcrypto.subtle : null;
  var textEncoder = new global.TextEncoder();
  var textDecoder = new global.TextDecoder();

  /* ---------- base64 ---------- */
  function bytesToB64(bytes) {
    var bin = "", i;
    for (i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    if (typeof global.btoa === "function") return global.btoa(bin);
    return Buffer.from(bytes).toString("base64");
  }
  function b64ToBytes(b64) {
    if (typeof global.atob === "function") {
      var bin = global.atob(b64), out = new Uint8Array(bin.length), i;
      for (i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(b64, "base64"));
  }

  /* ---------- crypto ---------- */
  var keyPromise = null;
  function getKey() {
    if (!keyPromise) {
      keyPromise = subtle.importKey("raw", b64ToBytes(KEY_B64), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    }
    return keyPromise;
  }
  async function encryptJSON(value) {
    var key = await getKey();
    var iv = webcrypto.getRandomValues(new Uint8Array(12));
    var cipher = await subtle.encrypt({ name: "AES-GCM", iv: iv }, key, textEncoder.encode(JSON.stringify(value)));
    return bytesToB64(iv) + "." + bytesToB64(new Uint8Array(cipher));
  }
  async function decryptJSON(text) {
    var parts = String(text || "").split(".");
    if (parts.length !== 2) return null;
    var key = await getKey();
    var plain = await subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(parts[0]) }, key, b64ToBytes(parts[1]));
    return JSON.parse(textDecoder.decode(plain));
  }

  /* ---------- state ---------- */
  var memory = {};
  function rawGet(key) {
    try {
      if (global.localStorage) return global.localStorage.getItem(key);
    } catch (e) {}
    return Object.prototype.hasOwnProperty.call(memory, key) ? memory[key] : null;
  }
  function rawSet(key, value) {
    try {
      if (global.localStorage) { global.localStorage.setItem(key, value); return; }
    } catch (e) {}
    memory[key] = value;
  }
  function newDeviceId() {
    var hex = "";
    try {
      var buf = new Uint8Array(8);
      webcrypto.getRandomValues(buf);
      for (var i = 0; i < buf.length; i++) hex += ("0" + buf[i].toString(16)).slice(-2);
    } catch (e) {}
    return "ntfy-" + (hex || String(Date.now()));
  }
  function readState() {
    var state = null;
    try {
      var raw = rawGet(LS_STATE);
      if (raw) state = JSON.parse(raw);
    } catch (e) {}
    if (!state || typeof state !== "object") state = {};
    if (!state.device) state.device = newDeviceId();
    state.seq = state.seq || 0;
    state.ops = Array.isArray(state.ops) ? state.ops : [];
    state.seen = Array.isArray(state.seen) ? state.seen : [];
    state.last = state.last || 0;
    state.received = state.received || 0;
    return state;
  }
  function writeState(state) {
    rawSet(LS_STATE, JSON.stringify(state));
  }

  /* ---------- receive ---------- */
  function ingest(payload) {
    if (!payload || payload.v !== 1 || !Array.isArray(payload.ops)) return 0;
    var state = readState();
    var added = 0, i, op;
    for (i = 0; i < payload.ops.length; i++) {
      op = payload.ops[i];
      if (!op || !op.operationId) continue;
      if (op.deviceId && op.deviceId === state.device) continue;
      if (state.seen.indexOf(op.operationId) >= 0) continue;
      state.seen.push(op.operationId);
      state.seq += 1;
      state.ops.push({ s: state.seq, o: op });
      added += 1;
    }
    if (state.seen.length > MAX_SEEN) state.seen = state.seen.slice(-MAX_SEEN);
    if (state.ops.length > MAX_OPS) state.ops = state.ops.slice(-MAX_OPS);
    if (added) {
      state.received += added;
      writeState(state);
    }
    return added;
  }

  async function handleIncoming(envelope) {
    if (!envelope || envelope.event !== "message") return;
    var body = typeof envelope.message === "string" && envelope.message ? envelope.message : null;
    if (!body) {
      var attach = envelope.attachment && envelope.attachment.url;
      if (!attach) return;
      try {
        var res = await global.fetch(attach);
        if (!res.ok) return;
        body = await res.text();
      } catch (e) {
        return;
      }
    }
    var payload = null;
    try {
      payload = await decryptJSON(body);
    } catch (e) {
      return; /* not ours, or damaged */
    }
    ingest(payload);
    if (envelope.time && envelope.time > readState().last) {
      var state = readState();
      state.last = envelope.time;
      writeState(state);
    }
  }

  async function catchUp() {
    if (!ready()) return false;
    var since = readState().last || "all";
    var res = await global.fetch(BASE + "/" + TOPIC + "/json?poll=1&since=" + encodeURIComponent(since));
    if (!res.ok) return false;
    var text = await res.text();
    var lines = text.split("\n");
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      var envelope = null;
      try {
        envelope = JSON.parse(line);
      } catch (e) {
        continue;
      }
      await handleIncoming(envelope);
    }
    return true;
  }

  var stream = null;
  var pollTimer = null;
  function openStream() {
    if (typeof global.EventSource !== "function") { startPolling(); return; }
    try {
      var since = readState().last || "all";
      stream = new global.EventSource(BASE + "/" + TOPIC + "/sse?since=" + encodeURIComponent(since));
      stream.onmessage = function (event) {
        var envelope = null;
        try {
          envelope = JSON.parse(event.data);
        } catch (e) {
          return;
        }
        handleIncoming(envelope);
      };
      stream.onerror = function () { /* EventSource reconnects by itself */ };
    } catch (e) {
      startPolling();
    }
  }
  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(function () { catchUp().catch(function () {}); }, 20000);
  }
  function wake() {
    catchUp().catch(function () {});
    if (!stream && !pollTimer) openStream();
  }

  /* ---------- publish ---------- */
  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }
  function splitChunks(operations) {
    var chunks = [], current = [], size = 0, i, len;
    for (i = 0; i < operations.length; i++) {
      len = JSON.stringify(operations[i]).length + 1;
      if (current.length && size + len > CHUNK_BYTES) {
        chunks.push(current);
        current = [];
        size = 0;
      }
      current.push(operations[i]);
      size += len;
    }
    if (current.length) chunks.push(current);
    return chunks;
  }
  async function sendChunk(body) {
    var url = BASE + "/" + TOPIC;
    var init = body.length > MSG_LIMIT
      ? { method: "PUT", body: body, headers: { "Content-Type": "text/plain", "Filename": "sync.txt" } }
      : { method: "POST", body: body, headers: { "Content-Type": "text/plain;charset=UTF-8" } };
    return global.fetch(url, init);
  }
  async function publishOps(operations) {
    if (!ready() || !operations.length) return [];
    var state = readState();
    var chunks = splitChunks(operations);
    var accepted = [], failed = 0, i, j, attempt, ok, res;
    for (i = 0; i < chunks.length; i++) {
      var body = await encryptJSON({ v: 1, d: state.device, ops: chunks[i] });
      ok = false;
      for (attempt = 0; attempt < 4 && !ok; attempt++) {
        try {
          res = await sendChunk(body);
          if (res.ok) ok = true;
          else if (res.status === 429 || res.status >= 500) await sleep(1500 * (attempt + 1));
          else break;
        } catch (e) {
          await sleep(1000 * (attempt + 1));
        }
      }
      if (ok) {
        for (j = 0; j < chunks[i].length; j++) accepted.push(chunks[i][j].operationId);
      } else {
        failed += 1;
      }
      if (i + 1 < chunks.length) await sleep(250);
    }
    if (!accepted.length && failed) throw new Error("Could not send changes to the other phones");
    return accepted;
  }

  /* ---------- transport shim ---------- */
  function jsonResponse(value, status) {
    return new global.Response(JSON.stringify(value), {
      status: status || 200,
      headers: { "Content-Type": "application/json" }
    });
  }
  function cursorFrom(url) {
    var match = /[?&]cursor=([^&]+)/.exec(url);
    if (!match) return 0;
    var value = Number(decodeURIComponent(match[1]));
    return isFinite(value) && value > 0 ? value : 0;
  }
  async function handleSync(url, init) {
    init = init || {};
    var method = String(init.method || "GET").toUpperCase();
    var state = readState();
    if (method === "POST") {
      var body = {};
      try {
        body = JSON.parse(init.body || "{}");
      } catch (e) {}
      var operations = Array.isArray(body.operations) ? body.operations : [];
      var accepted = await publishOps(operations);
      return jsonResponse({ accepted: accepted, cursor: readState().seq });
    }
    var cursor = cursorFrom(url);
    var pending = [];
    for (var i = 0; i < state.ops.length; i++) {
      if (state.ops[i].s > cursor) pending.push(state.ops[i].o);
    }
    return jsonResponse({ operations: pending, cursor: state.seq });
  }

  var nativeFetch = typeof global.fetch === "function" ? global.fetch.bind(global) : null;
  if (nativeFetch) {
    global.fetch = function (input, init) {
      try {
        var url = typeof input === "string" ? input : (input && input.url) || "";
        if (url.indexOf("/sync/operations") >= 0) return handleSync(url, init);
      } catch (e) {}
      return nativeFetch.apply(global, arguments);
    };
  }

  /* ---------- boot ---------- */
  function ready() {
    return !!(TOPIC && KEY_B64 && subtle && typeof global.fetch === "function");
  }
  function start() {
    if (!ready()) {
      if (global.console) global.console.warn("Cloud sync is not configured");
      return;
    }
    catchUp().catch(function () {}).then(openStream);
    if (global.addEventListener) {
      global.addEventListener("online", wake);
      global.addEventListener("focus", wake);
    }
    if (global.document && global.document.addEventListener) {
      global.document.addEventListener("visibilitychange", function () {
        if (global.document.visibilityState === "visible") wake();
      });
    }
  }
  start();

  global.TSS_SYNC_BRIDGE = {
    ready: ready,
    start: start,
    wake: wake,
    catchUp: catchUp,
    publishOps: publishOps,
    handleSync: handleSync,
    handleIncoming: handleIncoming,
    ingest: ingest,
    encryptJSON: encryptJSON,
    decryptJSON: decryptJSON,
    readState: readState,
    writeState: writeState
  };
})(typeof self !== "undefined" ? self : globalThis);
