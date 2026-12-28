// magpie-image-stripper — async gateway hook (runs in Bun plugin host).
// Before a request is routed/sent, classify every image through the configured
// image-safety backend (`POST <backendUrl>/classify`, multipart field "image").
// Only images whose verdict is allowed (label SFW by default) stay in the
// request; NSFW / NSFL / unverifiable images are removed or, with
// action: "reject", flagged so the companion middleware turns the request away.
//
// The middleware runs after this hook in magpie's gateway. This hook marks a
// processed body with MARKER_FIELD; the middleware consumes the marker before
// the request goes upstream. If this hook fails or times out, no marker is
// present and the middleware falls back to stripping every image (fail closed).

var MARKER_FIELD = "__magpie_image_guard__";
var GUARD = "magpie-image-stripper";
var DEFAULT_PLACEHOLDER = "[图片已移除]";
var DEFAULT_REJECT_MESSAGE = "图片未通过安全检测，请求已被 magpie-image-stripper 拒绝。";
var DEFAULT_BACKEND_URL = "http://127.0.0.1:8765";
var KNOWN_PROTOCOL = { chat: 1, responses: 1, anthropic: 1, gemini: 1 };
var DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;

// Per-host result cache: key is a digest of the image bytes + verdict policy,
// value is whether the image is allowed. Bounded FIFO/LRU-ish map.
var verdictCache = new Map();

function defaultOptions() {
  return {
    action: "strip",
    backendUrl: DEFAULT_BACKEND_URL,
    placeholder: DEFAULT_PLACEHOLDER,
    message: DEFAULT_REJECT_MESSAGE,
    maxDepth: 80,
    maxNodes: 100000,
    allowedLabels: ["SFW"],
    minScore: 0,
    backendTimeoutMs: 5000,
    maxImageBytes: DEFAULT_MAX_IMAGE_BYTES,
    cache: true,
    cacheMaxEntries: 256
  };
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function numberOption(value, fallback, min, max) {
  if (typeof value !== "number" || !isFinite(value)) return fallback;
  var n = value;
  if (n < min) n = min;
  if (n > max) n = max;
  return n;
}

function stringArray(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  var out = [];
  for (var i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") continue;
    var label = value[i].trim().toUpperCase();
    if (label.length > 0 && out.indexOf(label) < 0) out.push(label);
  }
  return out.length > 0 ? out : fallback;
}

function resolveOptions(ctx) {
  try {
    var raw = ctx && ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    var opts = defaultOptions();
    if (raw.action === "reject" || raw.action === "strip") opts.action = raw.action;
    if (typeof raw.backendUrl === "string") opts.backendUrl = raw.backendUrl.trim();
    if (typeof raw.placeholder === "string") opts.placeholder = raw.placeholder;
    if (typeof raw.message === "string" && raw.message.length > 0) opts.message = raw.message;
    if (typeof raw.maxDepth === "number") opts.maxDepth = numberOption(raw.maxDepth, opts.maxDepth, 1, 500);
    if (typeof raw.maxNodes === "number") opts.maxNodes = numberOption(raw.maxNodes, opts.maxNodes, 1, 1000000);
    if (hasOwn(raw, "allowedLabels")) opts.allowedLabels = stringArray(raw.allowedLabels, opts.allowedLabels);
    if (typeof raw.minScore === "number") opts.minScore = numberOption(raw.minScore, 0, 0, 1);
    if (typeof raw.backendTimeoutMs === "number") opts.backendTimeoutMs = numberOption(raw.backendTimeoutMs, 5000, 100, 30000);
    if (typeof raw.maxImageBytes === "number") opts.maxImageBytes = Math.floor(numberOption(raw.maxImageBytes, DEFAULT_MAX_IMAGE_BYTES, 1024, 20 * 1024 * 1024));
    if (typeof raw.cache === "boolean") opts.cache = raw.cache;
    if (typeof raw.cacheMaxEntries === "number") opts.cacheMaxEntries = Math.floor(numberOption(raw.cacheMaxEntries, 256, 1, 10000));
    return opts;
  } catch (e) {
    return defaultOptions();
  }
}

function protocolOf(ctx) {
  try {
    return ctx && typeof ctx.protocol === "string" ? ctx.protocol : "";
  } catch (e) {
    return "";
  }
}

function textPart(protocol, text) {
  if (protocol === "gemini") return { text: text };
  if (protocol === "responses") return { type: "input_text", text: text };
  return { type: "text", text: text };
}

function mimeOf(node) {
  if (!isObject(node)) return "";
  var candidates = [
    node.mimeType, node.mime_type, node.mediaType, node.media_type,
    node.inlineData && (node.inlineData.mimeType || node.inlineData.mime_type),
    node.inline_data && (node.inline_data.mimeType || node.inline_data.mime_type),
    node.fileData && (node.fileData.mimeType || node.fileData.mime_type),
    node.file_data && (node.file_data.mimeType || node.file_data.mime_type),
    node.source && (node.source.media_type || node.source.mediaType || node.source.mime_type || node.source.mimeType)
  ];
  for (var i = 0; i < candidates.length; i++) {
    if (typeof candidates[i] === "string" && candidates[i].length > 0) return candidates[i];
  }
  return "";
}

function isImageMime(value) {
  return typeof value === "string" && /^image\//i.test(value.trim());
}

function isGeminiBinaryPart(node) {
  if (!isObject(node)) return false;
  if (!hasOwn(node, "inlineData") && !hasOwn(node, "inline_data") &&
      !hasOwn(node, "fileData") && !hasOwn(node, "file_data")) return false;
  var mime = mimeOf(node);
  return mime === "" || isImageMime(mime);
}

function isImagePart(node, protocol) {
  if (!isObject(node)) return false;
  var type = typeof node.type === "string" ? node.type : "";
  if (type === "image_url" || type === "input_image" || type === "image") return true;
  if (protocol === "gemini" && isGeminiBinaryPart(node)) return true;
  if (type === "" && hasOwn(node, "image_url")) return true;
  if (type === "" && hasOwn(node, "input_image")) return true;
  if (type === "" && isObject(node.source) && isImageMime(mimeOf(node.source))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Image source extraction
// ---------------------------------------------------------------------------

function isDataUrl(value) {
  return typeof value === "string" && /^data:/i.test(value);
}

function isHttpUrl(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}

function decodeBase64(value, maxBytes) {
  var clean = String(value).replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (clean.length === 0) return null;
  if (clean.length > Math.ceil(maxBytes * 4 / 3) + 8) return null;
  var remainder = clean.length % 4;
  if (remainder === 1) return null;
  if (remainder) clean += "====".slice(0, 4 - remainder);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  var binary;
  try {
    binary = atob(clean);
  } catch (e) {
    return null;
  }
  if (binary.length > maxBytes) return null;
  var bytes = new Uint8Array(binary.length);
  for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function parseDataUrl(value, maxBytes) {
  var comma = value.indexOf(",");
  if (comma < 0) return null;
  var meta = value.slice(5, comma);
  var payload = value.slice(comma + 1);
  var metaParts = meta.split(";");
  var mime = (metaParts[0] || "").trim().toLowerCase();
  if (mime === "") mime = "image/png";
  var isBase64 = false;
  for (var i = 1; i < metaParts.length; i++) {
    if (metaParts[i].trim().toLowerCase() === "base64") isBase64 = true;
  }
  var bytes;
  if (isBase64) {
    bytes = decodeBase64(payload, maxBytes);
  } else {
    try {
      var decoded = decodeURIComponent(payload);
      if (decoded.length > maxBytes) return null;
      bytes = new Uint8Array(decoded.length);
      for (var j = 0; j < decoded.length; j++) bytes[j] = decoded.charCodeAt(j);
    } catch (e) {
      return null;
    }
  }
  if (!bytes || bytes.length === 0) return null;
  return { kind: "bytes", bytes: bytes, mime: mime };
}

function urlDescriptor(url, maxBytes) {
  if (typeof url !== "string" || url.length === 0) return { kind: "unsupported" };
  if (isDataUrl(url)) {
    var parsed = parseDataUrl(url, maxBytes);
    return parsed || { kind: "unsupported" };
  }
  if (isHttpUrl(url)) return { kind: "url", url: url, mime: "" };
  return { kind: "unsupported" };
}

function extractImageSource(part, protocol, maxBytes) {
  if (!isObject(part)) return { kind: "unsupported" };
  var type = typeof part.type === "string" ? part.type : "";

  // OpenAI Chat / Responses image parts.
  if (type === "image_url" || type === "input_image" || hasOwn(part, "image_url")) {
    var imageUrl = part.image_url;
    if (isObject(imageUrl)) {
      if (typeof imageUrl.url === "string") return urlDescriptor(imageUrl.url, maxBytes);
      if (typeof imageUrl.data === "string") {
        var inline = decodeBase64(imageUrl.data, maxBytes);
        if (inline) return { kind: "bytes", bytes: inline, mime: imageUrl.mime_type || imageUrl.mimeType || "image/png" };
      }
      return { kind: "unsupported" };
    }
    if (typeof imageUrl === "string") return urlDescriptor(imageUrl, maxBytes);
    if (typeof part.url === "string") return urlDescriptor(part.url, maxBytes);
    if (typeof part.file_id === "string" || typeof part.fileId === "string") return { kind: "unsupported" };
    return { kind: "unsupported" };
  }

  // Anthropic Messages image block with source { base64 | url | file }.
  if (type === "image" || hasOwn(part, "source")) {
    var source = part.source;
    if (isObject(source)) {
      var sourceType = typeof source.type === "string" ? source.type.toLowerCase() : "";
      if (sourceType === "base64" || (sourceType === "" && typeof source.data === "string")) {
        if (typeof source.data !== "string") return { kind: "unsupported" };
        if (isDataUrl(source.data)) {
          var dataUrlDesc = urlDescriptor(source.data, maxBytes);
          if (dataUrlDesc.kind === "bytes" && !dataUrlDesc.mime && source.media_type) dataUrlDesc.mime = source.media_type;
          return dataUrlDesc;
        }
        var bytes = decodeBase64(source.data, maxBytes);
        if (!bytes) return { kind: "unsupported" };
        return { kind: "bytes", bytes: bytes, mime: source.media_type || source.mime_type || "image/png" };
      }
      if (sourceType === "url" || typeof source.url === "string") {
        return urlDescriptor(source.url, maxBytes);
      }
      // file_id / file sources need a provider files API this hook does not have.
      return { kind: "unsupported" };
    }
    if (typeof part.data === "string") {
      if (isDataUrl(part.data)) return urlDescriptor(part.data, maxBytes);
      var directBytes = decodeBase64(part.data, maxBytes);
      if (directBytes) return { kind: "bytes", bytes: directBytes, mime: mimeOf(part) || "image/png" };
    }
    if (typeof part.url === "string") return urlDescriptor(part.url, maxBytes);
    return { kind: "unsupported" };
  }

  // Gemini inlineData / fileData.
  if (protocol === "gemini" || hasOwn(part, "inlineData") || hasOwn(part, "inline_data") ||
      hasOwn(part, "fileData") || hasOwn(part, "file_data")) {
    var inline = part.inlineData || part.inline_data;
    if (isObject(inline)) {
      var inlineMime = inline.mimeType || inline.mime_type || part.mimeType || part.mime_type || "";
      if (typeof inline.data !== "string") return { kind: "unsupported" };
      if (isDataUrl(inline.data)) {
        var inlineDesc = urlDescriptor(inline.data, maxBytes);
        if (inlineDesc.kind === "bytes" && !inlineDesc.mime && inlineMime) inlineDesc.mime = inlineMime;
        return inlineDesc;
      }
      var inlineBytes = decodeBase64(inline.data, maxBytes);
      if (!inlineBytes) return { kind: "unsupported" };
      return { kind: "bytes", bytes: inlineBytes, mime: inlineMime || "image/png" };
    }
    var fileData = part.fileData || part.file_data;
    if (isObject(fileData)) {
      var uri = fileData.fileUri || fileData.file_uri || fileData.url || "";
      var fileMime = fileData.mimeType || fileData.mime_type || part.mimeType || part.mime_type || "";
      if (isHttpUrl(uri)) return { kind: "url", url: uri, mime: fileMime };
      return { kind: "unsupported" };
    }
    return { kind: "unsupported" };
  }

  return { kind: "unsupported" };
}

// ---------------------------------------------------------------------------
// Classification backend
// ---------------------------------------------------------------------------

function classifyEndpoint(backendUrl) {
  if (typeof backendUrl !== "string") return null;
  var trimmed = backendUrl.trim();
  if (!isHttpUrl(trimmed)) return null;
  trimmed = trimmed.replace(/\/+$/, "");
  if (/\/classify$/i.test(trimmed)) return trimmed;
  return trimmed + "/classify";
}

function makeSignal(parentSignal, ms) {
  var controller = new AbortController();
  var timer = setTimeout(function () {
    try { controller.abort(new Error("timeout")); } catch (e) { /* ignore */ }
  }, ms);
  var onAbort = function () {
    try { controller.abort(new Error("aborted")); } catch (e) { /* ignore */ }
  };
  if (parentSignal) {
    try {
      if (parentSignal.aborted) onAbort();
      else parentSignal.addEventListener("abort", onAbort, { once: true });
    } catch (e) { /* ignore */ }
  }
  return {
    signal: controller.signal,
    done: function () {
      try { clearTimeout(timer); } catch (e) { /* ignore */ }
      try { if (parentSignal) parentSignal.removeEventListener("abort", onAbort); } catch (e) { /* ignore */ }
    }
  };
}

async function readResponseLimited(response, maxBytes) {
  var declared = Number(response.headers && response.headers.get ? response.headers.get("content-length") : 0);
  if (isFinite(declared) && declared > maxBytes) {
    try { if (response.body && response.body.cancel) await response.body.cancel(); } catch (e) { /* ignore */ }
    return null;
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    var buffer = new Uint8Array(await response.arrayBuffer());
    return buffer.length > maxBytes ? null : buffer;
  }
  var reader = response.body.getReader();
  var chunks = [];
  var total = 0;
  try {
    while (true) {
      var step = await reader.read();
      if (step.done) break;
      var chunk = step.value;
      if (!chunk) continue;
      total += chunk.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (e) { /* ignore */ }
        return null;
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock(); } catch (e) { /* ignore */ }
  }
  var out = new Uint8Array(total);
  var offset = 0;
  for (var i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

async function fetchImageBytes(desc, options, parentSignal) {
  var timer = makeSignal(parentSignal, options.backendTimeoutMs);
  try {
    var res = await fetch(desc.url, { method: "GET", redirect: "follow", signal: timer.signal });
    if (!res || !res.ok) {
      try { if (res && res.body && res.body.cancel) await res.body.cancel(); } catch (e) { /* ignore */ }
      return null;
    }
    var contentType = res.headers && res.headers.get ? (res.headers.get("content-type") || "") : "";
    var mime = contentType.split(";")[0].trim().toLowerCase();
    if (mime === "" && desc.mime) mime = String(desc.mime).toLowerCase();
    var bytes = await readResponseLimited(res, options.maxImageBytes);
    if (!bytes || bytes.length === 0) return null;
    return { bytes: bytes, mime: mime };
  } catch (e) {
    return null;
  } finally {
    timer.done();
  }
}

async function digestKey(bytes) {
  try {
    if (typeof crypto === "undefined" || !crypto.subtle || !crypto.subtle.digest) return "";
    var digest = await crypto.subtle.digest("SHA-256", bytes);
    var view = new Uint8Array(digest);
    var hex = "";
    for (var i = 0; i < view.length; i++) {
      var part = view[i].toString(16);
      hex += part.length === 1 ? "0" + part : part;
    }
    return hex;
  } catch (e) {
    return "";
  }
}

function cacheKeyFor(hash, options) {
  return [hash, classifyEndpoint(options.backendUrl) || "", options.allowedLabels.join(","), String(options.minScore)].join("|");
}

function cacheGet(key, options) {
  if (!options.cache || !key || !verdictCache.has(key)) return undefined;
  var value = verdictCache.get(key);
  verdictCache.delete(key);
  verdictCache.set(key, value);
  return value;
}

function cacheSet(key, value, options) {
  if (!options.cache || !key) return;
  if (verdictCache.has(key)) verdictCache.delete(key);
  verdictCache.set(key, value);
  while (verdictCache.size > options.cacheMaxEntries) {
    var first = verdictCache.keys().next();
    if (first.done) break;
    verdictCache.delete(first.value);
  }
}

function findProbability(probabilities, label) {
  if (!isObject(probabilities)) return null;
  var wanted = label.toUpperCase();
  var keys = Object.keys(probabilities);
  for (var i = 0; i < keys.length; i++) {
    if (keys[i].toUpperCase() === wanted) {
      var value = probabilities[keys[i]];
      return typeof value === "number" && isFinite(value) ? value : null;
    }
  }
  return null;
}

function verdictAllows(data, options) {
  if (!isObject(data)) return false;
  var label = typeof data.label === "string" ? data.label.trim().toUpperCase() : "";
  var probabilities = isObject(data.probabilities) ? data.probabilities : null;
  var probability = typeof data.probability === "number" && isFinite(data.probability) ? data.probability : null;

  if (!label && probabilities) {
    var bestLabel = "";
    var bestValue = -Infinity;
    var keys = Object.keys(probabilities);
    for (var i = 0; i < keys.length; i++) {
      var value = probabilities[keys[i]];
      if (typeof value === "number" && isFinite(value) && value > bestValue) {
        bestValue = value;
        bestLabel = keys[i].toUpperCase();
      }
    }
    if (bestLabel) {
      label = bestLabel;
      probability = bestValue;
    }
  }
  if (!label || options.allowedLabels.indexOf(label) < 0) return false;
  if (options.minScore > 0) {
    var score = probability;
    if (probabilities) {
      var fromMap = findProbability(probabilities, label);
      if (fromMap !== null) score = score === null ? fromMap : Math.min(score, fromMap);
    }
    if (score === null || score < options.minScore) return false;
  }
  return true;
}

async function classifyImage(desc, options, parentSignal) {
  // 1. Resolve bytes (inline decode already done; remote URL fetch).
  var bytes = null;
  var mime = "";
  try {
    if (desc.kind === "bytes") {
      bytes = desc.bytes;
      mime = desc.mime || "";
    } else if (desc.kind === "url") {
      var fetched = await fetchImageBytes(desc, options, parentSignal);
      if (!fetched) return { allowed: false, reason: "fetch-failed" };
      bytes = fetched.bytes;
      mime = fetched.mime || desc.mime || "";
    } else {
      return { allowed: false, reason: "unsupported" };
    }
  } catch (e) {
    return { allowed: false, reason: "decode-failed" };
  }
  if (!bytes || bytes.length === 0) return { allowed: false, reason: "empty" };
  if (bytes.length > options.maxImageBytes) return { allowed: false, reason: "too-large" };

  // 2. Cache lookup.
  var hash = await digestKey(bytes);
  var cacheKey = cacheKeyFor(hash, options);
  var cached = cacheGet(cacheKey, options);
  if (cached !== undefined) return { allowed: cached, reason: "cache" };

  // 3. POST multipart/form-data to the backend.
  var endpoint = classifyEndpoint(options.backendUrl);
  if (!endpoint) {
    cacheSet(cacheKey, false, options);
    return { allowed: false, reason: "bad-backend-url" };
  }
  var timer = makeSignal(parentSignal, options.backendTimeoutMs);
  var allowed = false;
  var reason = "unverified";
  try {
    var form = new FormData();
    var blobType = isImageMime(mime) ? mime : "application/octet-stream";
    var filename = "image." + (blobType === "image/jpeg" ? "jpg" : blobType === "image/webp" ? "webp" : blobType === "image/gif" ? "gif" : "png");
    form.append("image", new Blob([bytes], { type: blobType }), filename);
    var res = await fetch(endpoint, { method: "POST", body: form, signal: timer.signal });
    if (!res) {
      reason = "no-response";
    } else if (!res.ok) {
      reason = "http-" + res.status;
      try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) { /* ignore */ }
    } else {
      var data = await res.json();
      allowed = verdictAllows(data, options);
      reason = allowed ? "ok" : "blocked";
    }
  } catch (e) {
    allowed = false;
    reason = "classify-failed";
  } finally {
    timer.done();
  }
  // Only cache definitive backend answers (not transient fetch/network failures).
  if (reason === "ok" || reason === "blocked") cacheSet(cacheKey, allowed, options);
  return { allowed: allowed, reason: reason };
}

async function judgeImagePart(part, protocol, options, parentSignal) {
  try {
    var desc = extractImageSource(part, protocol, options.maxImageBytes);
    return await classifyImage(desc, options, parentSignal);
  } catch (e) {
    return { allowed: false, reason: "internal-error" };
  }
}

// ---------------------------------------------------------------------------
// Body traversal (async rewrite, mirrors the middleware's protocol coverage)
// ---------------------------------------------------------------------------

function newState() {
  return { nodes: 0, images: 0, blocked: 0, limited: false };
}

function visitNode(state, options, depth) {
  if (depth > options.maxDepth) {
    state.limited = true;
    return false;
  }
  state.nodes++;
  if (state.nodes > options.maxNodes) {
    state.limited = true;
    return false;
  }
  return true;
}

function canVisitArray(value, state, options) {
  if (value.length > options.maxNodes - state.nodes) {
    state.limited = true;
    return false;
  }
  return true;
}

async function rewriteContentValue(value, protocol, options, state, depth, parentSignal) {
  if (Array.isArray(value)) {
    if (!canVisitArray(value, state, options)) return value;
    var out = [];
    for (var i = 0; i < value.length; i++) {
      out.push(await rewritePart(value[i], protocol, options, state, depth + 1, parentSignal));
    }
    return out;
  }
  if (isObject(value)) return rewritePart(value, protocol, options, state, depth, parentSignal);
  return value;
}

async function rewritePart(value, protocol, options, state, depth, parentSignal) {
  if (!visitNode(state, options, depth)) return value;
  if (Array.isArray(value)) return rewriteContentValue(value, protocol, options, state, depth, parentSignal);
  if (isImagePart(value, protocol)) {
    state.images++;
    var verdict = await judgeImagePart(value, protocol, options, parentSignal);
    if (verdict.allowed) return value;
    state.blocked++;
    return textPart(protocol, options.placeholder);
  }
  if (!isObject(value)) return value;

  var type = typeof value.type === "string" ? value.type : "";
  if (type === "tool_result" && hasOwn(value, "content")) {
    value.content = await rewriteContentValue(value.content, protocol, options, state, depth + 1, parentSignal);
  } else if (type === "function_call_output" && hasOwn(value, "output")) {
    value.output = await rewriteToolResultValue(value.output, protocol, options, state, depth + 1, parentSignal);
  } else if (protocol === "gemini" && hasOwn(value, "functionResponse")) {
    value.functionResponse = await rewriteToolResultValue(value.functionResponse, protocol, options, state, depth + 1, parentSignal);
  }
  return value;
}

async function rewriteToolResultValue(value, protocol, options, state, depth, parentSignal) {
  if (Array.isArray(value)) {
    if (!canVisitArray(value, state, options)) return value;
    var out = [];
    for (var i = 0; i < value.length; i++) {
      out.push(await rewriteToolResultValue(value[i], protocol, options, state, depth + 1, parentSignal));
    }
    return out;
  }
  if (!isObject(value)) return value;
  if (!visitNode(state, options, depth)) return value;
  if (isImagePart(value, protocol)) {
    state.images++;
    var verdict = await judgeImagePart(value, protocol, options, parentSignal);
    if (verdict.allowed) return value;
    state.blocked++;
    return textPart(protocol, options.placeholder);
  }

  if (hasOwn(value, "content")) {
    value.content = await rewriteContentValue(value.content, protocol, options, state, depth + 1, parentSignal);
  }
  if (hasOwn(value, "parts")) {
    value.parts = await rewriteContentValue(value.parts, protocol, options, state, depth + 1, parentSignal);
  }
  if (hasOwn(value, "output")) {
    value.output = await rewriteToolResultValue(value.output, protocol, options, state, depth + 1, parentSignal);
  }
  if (hasOwn(value, "result")) {
    value.result = await rewriteToolResultValue(value.result, protocol, options, state, depth + 1, parentSignal);
  }
  if (hasOwn(value, "response")) {
    value.response = await rewriteToolResultValue(value.response, protocol, options, state, depth + 1, parentSignal);
  }
  if (hasOwn(value, "functionResponse")) {
    value.functionResponse = await rewriteToolResultValue(value.functionResponse, protocol, options, state, depth + 1, parentSignal);
  }
  return value;
}

function cloneBody(body) {
  try {
    if (typeof structuredClone === "function") return structuredClone(body);
  } catch (e) { /* fall through */ }
  return JSON.parse(JSON.stringify(body));
}

async function rewriteBody(body, protocol, options, parentSignal) {
  var state = newState();
  if (!isObject(body) || KNOWN_PROTOCOL[protocol] !== 1) {
    return { failed: true, state: state };
  }
  var work;
  try {
    work = cloneBody(body);
  } catch (e) {
    return { failed: true, state: state };
  }

  try {
    if (protocol === "chat" || protocol === "anthropic") {
      if (hasOwn(work, "messages") && !Array.isArray(work.messages)) {
        return { failed: true, state: state };
      }
      var messages = work.messages;
      if (Array.isArray(messages)) {
        if (!canVisitArray(messages, state, options)) return { failed: true, state: state };
        for (var i = 0; i < messages.length; i++) {
          if (!visitNode(state, options, 1)) return { failed: true, state: state };
          var message = messages[i];
          if (!isObject(message) || !hasOwn(message, "content")) continue;
          message.content = await rewriteContentValue(message.content, protocol, options, state, 2, parentSignal);
          if (state.limited) return { failed: true, state: state };
        }
      }
    } else if (protocol === "responses") {
      if (hasOwn(work, "input") && typeof work.input !== "string" && !Array.isArray(work.input)) {
        return { failed: true, state: state };
      }
      var input = work.input;
      if (Array.isArray(input)) {
        if (!canVisitArray(input, state, options)) return { failed: true, state: state };
        for (var j = 0; j < input.length; j++) {
          if (!visitNode(state, options, 1)) return { failed: true, state: state };
          var item = input[j];
          if (!isObject(item)) continue;
          var itemType = typeof item.type === "string" ? item.type : "";
          if (itemType === "function_call_output" && hasOwn(item, "output")) {
            item.output = await rewriteToolResultValue(item.output, protocol, options, state, 2, parentSignal);
          } else if (itemType !== "function_call" &&
                     (itemType === "message" || itemType === "" || typeof item.role === "string") &&
                     hasOwn(item, "content")) {
            item.content = await rewriteContentValue(item.content, protocol, options, state, 2, parentSignal);
          }
          if (state.limited) return { failed: true, state: state };
        }
      }
    } else if (protocol === "gemini") {
      if (hasOwn(work, "contents") && !Array.isArray(work.contents)) {
        return { failed: true, state: state };
      }
      var contents = work.contents;
      if (Array.isArray(contents)) {
        if (!canVisitArray(contents, state, options)) return { failed: true, state: state };
        for (var k = 0; k < contents.length; k++) {
          if (!visitNode(state, options, 1)) return { failed: true, state: state };
          var geminiContent = contents[k];
          if (!isObject(geminiContent) || !Array.isArray(geminiContent.parts)) continue;
          geminiContent.parts = await rewriteContentValue(geminiContent.parts, protocol, options, state, 2, parentSignal);
          if (state.limited) return { failed: true, state: state };
        }
      }
    }

    if (state.limited) return { failed: true, state: state };
    return { failed: false, body: work, images: state.images, blocked: state.blocked };
  } catch (e) {
    return { failed: true, state: state };
  }
}

// ---------------------------------------------------------------------------
// Hook entry point
// ---------------------------------------------------------------------------

export async function onRequest(body, ctx) {
  var options = resolveOptions(ctx);
  var protocol = protocolOf(ctx);
  if (!isObject(body) || KNOWN_PROTOCOL[protocol] !== 1) return undefined;

  var parentSignal = ctx && ctx.signal ? ctx.signal : undefined;
  var result = await rewriteBody(body, protocol, options, parentSignal);
  if (result.failed) {
    // Leave the original body untouched and unmarked: the sync middleware
    // runs next and strips every image as the fail-closed fallback.
    return undefined;
  }
  if (result.images === 0) return undefined;

  try {
    result.body[MARKER_FIELD] = {
      guard: GUARD,
      v: 1,
      images: result.images,
      blocked: result.blocked
    };
  } catch (e) {
    return undefined;
  }
  return result.body;
}

// Exposed for tests only; magpie reads onRequest from this hooks file.
export var __test = {
  resolveOptions: resolveOptions,
  extractImageSource: extractImageSource,
  verdictAllows: verdictAllows,
  classifyEndpoint: classifyEndpoint,
  rewriteBody: rewriteBody,
  clearCache: function () { verdictCache.clear(); },
  MARKER_FIELD: MARKER_FIELD
};
