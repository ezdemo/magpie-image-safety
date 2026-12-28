// magpie-image-stripper — sync gateway middleware (runs in moejs, no fetch).
// The async hooks file (image-stripper.hooks.js, Bun) classifies every image
// through the configured backend and marks a processed body with
// MARKER_FIELD. This middleware consumes that marker: hook-approved SFW
// images pass through untouched, and action: "reject" rejects a request whose
// images were blocked. When no valid marker is present (hook disabled, failed
// or timed out), it falls back to stripping every image (fail closed).
// 只使用 Magpie moejs 支持的标准 JavaScript，不导入任何模块。

var DEFAULT_PLACEHOLDER = "[图片已移除]";
var DEFAULT_REJECT_MESSAGE = "图片未通过安全检测，请求已被 magpie-image-stripper 拒绝。";
var MARKER_FIELD = "__magpie_image_guard__";
var GUARD = "magpie-image-stripper";
var KNOWN_PROTOCOL = { chat: 1, responses: 1, anthropic: 1, gemini: 1 };
var SAFE_FIELDS = [
  "model", "stream", "max_tokens", "max_output_tokens", "maxOutputTokens",
  "temperature", "top_p", "topP", "top_k", "topK", "n", "seed", "user",
  "store", "include", "parallel_tool_calls", "parallelToolCalls",
  "service_tier", "serviceTier"
];

function defaultOptions() {
  return {
    action: "strip",
    placeholder: DEFAULT_PLACEHOLDER,
    message: DEFAULT_REJECT_MESSAGE,
    maxDepth: 80,
    maxNodes: 100000
  };
}

function numberOption(value, fallback, min, max) {
  if (typeof value !== "number" || !isFinite(value)) return fallback;
  var n = Math.floor(value);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function resolveOptions(ctx) {
  try {
    var raw = ctx && ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    var opts = defaultOptions();
    if (raw.action === "reject" || raw.action === "strip") opts.action = raw.action;
    if (typeof raw.placeholder === "string") opts.placeholder = raw.placeholder;
    if (typeof raw.message === "string" && raw.message.length > 0) opts.message = raw.message;
    if (typeof raw.maxDepth === "number") opts.maxDepth = numberOption(raw.maxDepth, opts.maxDepth, 1, 500);
    if (typeof raw.maxNodes === "number") opts.maxNodes = numberOption(raw.maxNodes, opts.maxNodes, 1, 1000000);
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

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

// Marker written by image-stripper.hooks.js after it classified the images.
// It stays on the body between onRequest and onProvider and is removed before
// anything is sent upstream.
function readMarker(body) {
  try {
    if (!isObject(body) || !hasOwn(body, MARKER_FIELD)) return null;
    var marker = body[MARKER_FIELD];
    if (!isObject(marker) || marker.guard !== GUARD || marker.v !== 1) return null;
    var images = typeof marker.images === "number" && isFinite(marker.images) ? Math.max(0, Math.floor(marker.images)) : 0;
    var blocked = typeof marker.blocked === "number" && isFinite(marker.blocked) ? Math.max(0, Math.floor(marker.blocked)) : 0;
    return { images: images, blocked: blocked };
  } catch (e) {
    return null;
  }
}

function deleteMarker(body) {
  try {
    if (isObject(body) && hasOwn(body, MARKER_FIELD)) delete body[MARKER_FIELD];
  } catch (e) {
    // 删除失败也不能阻断后续的安全降级。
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
  // 明确的非图片 MIME 保留；缺失 MIME 时按疑似图片处理，避免漏过。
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

function newState() {
  return { nodes: 0, changes: 0, images: 0, limited: false };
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

function replaceImage(protocol, options, state) {
  state.changes++;
  state.images++;
  return textPart(protocol, options.placeholder);
}

function rewriteContentValue(value, protocol, options, state, depth) {
  if (Array.isArray(value)) {
    if (!canVisitArray(value, state, options)) return value;
    var before = state.changes;
    var out = [];
    for (var i = 0; i < value.length; i++) {
      out.push(rewritePart(value[i], protocol, options, state, depth + 1));
      if (state.limited) return value;
    }
    return state.changes === before ? value : out;
  }
  if (isObject(value)) return rewritePart(value, protocol, options, state, depth);
  return value;
}

function rewritePart(value, protocol, options, state, depth) {
  if (!visitNode(state, options, depth)) return value;
  if (Array.isArray(value)) return rewriteContentValue(value, protocol, options, state, depth);
  if (isImagePart(value, protocol)) return replaceImage(protocol, options, state);
  if (!isObject(value)) return value;

  var type = typeof value.type === "string" ? value.type : "";
  if (type === "tool_result" && hasOwn(value, "content")) {
    var beforeResult = state.changes;
    var resultContent = rewriteContentValue(value.content, protocol, options, state, depth + 1);
    if (state.changes !== beforeResult) value.content = resultContent;
  } else if (type === "function_call_output" && hasOwn(value, "output")) {
    var beforeOutput = state.changes;
    var output = rewriteToolResultValue(value.output, protocol, options, state, depth + 1);
    if (state.changes !== beforeOutput) value.output = output;
  } else if (protocol === "gemini" && hasOwn(value, "functionResponse")) {
    var beforeResponse = state.changes;
    var response = rewriteToolResultValue(value.functionResponse, protocol, options, state, depth + 1);
    if (state.changes !== beforeResponse) value.functionResponse = response;
  }
  return value;
}

function rewriteToolResultValue(value, protocol, options, state, depth) {
  if (Array.isArray(value)) {
    if (!canVisitArray(value, state, options)) return value;
    var beforeArray = state.changes;
    var out = [];
    for (var i = 0; i < value.length; i++) {
      out.push(rewriteToolResultValue(value[i], protocol, options, state, depth + 1));
      if (state.limited) return value;
    }
    return state.changes === beforeArray ? value : out;
  }
  if (!isObject(value)) return value;
  if (!visitNode(state, options, depth)) return value;
  if (isImagePart(value, protocol)) return replaceImage(protocol, options, state);

  if (hasOwn(value, "content")) {
    var beforeContent = state.changes;
    var content = rewriteContentValue(value.content, protocol, options, state, depth + 1);
    if (state.changes !== beforeContent) value.content = content;
  }
  if (hasOwn(value, "parts")) {
    var beforeParts = state.changes;
    var parts = rewriteContentValue(value.parts, protocol, options, state, depth + 1);
    if (state.changes !== beforeParts) value.parts = parts;
  }
  if (hasOwn(value, "output")) {
    var beforeOutput = state.changes;
    var output = rewriteToolResultValue(value.output, protocol, options, state, depth + 1);
    if (state.changes !== beforeOutput) value.output = output;
  }
  if (hasOwn(value, "result")) {
    var beforeResult = state.changes;
    var result = rewriteToolResultValue(value.result, protocol, options, state, depth + 1);
    if (state.changes !== beforeResult) value.result = result;
  }
  if (hasOwn(value, "response")) {
    var beforeResponse = state.changes;
    var response = rewriteToolResultValue(value.response, protocol, options, state, depth + 1);
    if (state.changes !== beforeResponse) value.response = response;
  }
  if (hasOwn(value, "functionResponse")) {
    var beforeFunctionResponse = state.changes;
    var functionResponse = rewriteToolResultValue(value.functionResponse, protocol, options, state, depth + 1);
    if (state.changes !== beforeFunctionResponse) value.functionResponse = functionResponse;
  }
  return value;
}

function rewriteBody(body, protocol, options) {
  var state = newState();
  try {
    if (!isObject(body) || KNOWN_PROTOCOL[protocol] !== 1) {
      return { fallback: true, state: state };
    }

    if (protocol === "chat" || protocol === "anthropic") {
      if (hasOwn(body, "messages") && !Array.isArray(body.messages)) {
        return { fallback: true, state: state };
      }
      var messages = body.messages;
      if (Array.isArray(messages)) {
        if (!canVisitArray(messages, state, options)) return { fallback: true, state: state };
        for (var i = 0; i < messages.length; i++) {
          if (!visitNode(state, options, 1)) return { fallback: true, state: state };
          var message = messages[i];
          if (!isObject(message) || !hasOwn(message, "content")) continue;
          var beforeMessage = state.changes;
          var content = rewriteContentValue(message.content, protocol, options, state, 2);
          if (state.changes !== beforeMessage) message.content = content;
        }
      }
    } else if (protocol === "responses") {
      if (hasOwn(body, "input") && typeof body.input !== "string" && !Array.isArray(body.input)) {
        return { fallback: true, state: state };
      }
      var input = body.input;
      if (Array.isArray(input)) {
        if (!canVisitArray(input, state, options)) return { fallback: true, state: state };
        for (var j = 0; j < input.length; j++) {
          if (!visitNode(state, options, 1)) return { fallback: true, state: state };
          var item = input[j];
          if (!isObject(item)) continue;
          var beforeItem = state.changes;
          var itemType = typeof item.type === "string" ? item.type : "";
          if (itemType === "function_call_output" && hasOwn(item, "output")) {
            var output = rewriteToolResultValue(item.output, protocol, options, state, 2);
            if (state.changes !== beforeItem) item.output = output;
          } else if (itemType !== "function_call" &&
                     (itemType === "message" || itemType === "" || typeof item.role === "string") &&
                     hasOwn(item, "content")) {
            var itemContent = rewriteContentValue(item.content, protocol, options, state, 2);
            if (state.changes !== beforeItem) item.content = itemContent;
          }
        }
      }
    } else if (protocol === "gemini") {
      if (hasOwn(body, "contents") && !Array.isArray(body.contents)) {
        return { fallback: true, state: state };
      }
      var contents = body.contents;
      if (Array.isArray(contents)) {
        if (!canVisitArray(contents, state, options)) return { fallback: true, state: state };
        for (var k = 0; k < contents.length; k++) {
          if (!visitNode(state, options, 1)) return { fallback: true, state: state };
          var geminiContent = contents[k];
          if (!isObject(geminiContent) || !Array.isArray(geminiContent.parts)) continue;
          var beforeParts = state.changes;
          var parts = rewriteContentValue(geminiContent.parts, protocol, options, state, 2);
          if (state.changes !== beforeParts) geminiContent.parts = parts;
        }
      }
    }

    if (state.limited) return { fallback: true, state: state };
    return { fallback: false, body: body, changes: state.changes, images: state.images };
  } catch (e) {
    return { fallback: true, state: state };
  }
}

function isSafeScalarOrArray(value) {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
  if (!Array.isArray(value)) return false;
  for (var i = 0; i < value.length; i++) {
    var item = value[i];
    if (item !== null && typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") return false;
  }
  return true;
}

function safeFallback(body, ctx, options) {
  var protocol = protocolOf(ctx);
  var marker = options && typeof options.placeholder === "string" && options.placeholder.length > 0
    ? options.placeholder
    : DEFAULT_PLACEHOLDER;
  var out = {};
  try {
    if (isObject(body)) {
      for (var i = 0; i < SAFE_FIELDS.length; i++) {
        var key = SAFE_FIELDS[i];
        if (!hasOwn(body, key)) continue;
        var value = body[key];
        if (isSafeScalarOrArray(value)) out[key] = value;
      }
    }
  } catch (e) {
    // 保留可读取的字段；任何读取异常都不阻止生成安全的纯文本请求。
  }

  try {
    if (protocol === "gemini") {
      out.contents = [{ role: "user", parts: [{ text: marker }] }];
    } else if (protocol === "responses") {
      out.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: marker }] }];
    } else if (protocol === "anthropic") {
      out.messages = [{ role: "user", content: [{ type: "text", text: marker }] }];
    } else if (protocol === "chat") {
      out.messages = [{ role: "user", content: marker }];
    } else {
      out.messages = [{ role: "user", content: marker }];
      out.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: marker }] }];
      out.contents = [{ role: "user", parts: [{ text: marker }] }];
    }
  } catch (e) {
    return { messages: [{ role: "user", content: marker }] };
  }
  return out;
}

export function onRequest(body, ctx) {
  var options = resolveOptions(ctx);
  var marker = readMarker(body);
  if (marker) {
    if (options.action === "reject" && marker.blocked > 0) {
      try {
        if (ctx && typeof ctx.reject === "function") {
          ctx.reject(400, options.message);
          return undefined;
        }
      } catch (e) {
        // reject 不可用时仍不能把图片原样放行。
      }
      deleteMarker(body);
      var rejected = rewriteBody(body, protocolOf(ctx), options);
      if (rejected.fallback) return safeFallback(body, ctx, options);
      return rejected.changes > 0 ? rejected.body : body;
    }
    // 钩子已检测：仅保留通过的 SFW 图片；marker 交给 onProvider 删除。
    return body;
  }

  // 没有钩子 marker：旧行为 / 失败关闭兜底，移除请求中的所有图片。
  deleteMarker(body);
  var result = rewriteBody(body, protocolOf(ctx), options);
  if (result.fallback) return safeFallback(body, ctx, options);

  if (result.images > 0 && options.action === "reject") {
    try {
      if (ctx && typeof ctx.reject === "function") {
        ctx.reject(400, options.message);
        return undefined;
      }
    } catch (e) {
      // reject 不可用时仍不能把图片原样放行。
    }
    return safeFallback(body, ctx, options);
  }
  return result.changes > 0 ? result.body : body;
}

export function onProvider(body, ctx) {
  var options = resolveOptions(ctx);
  var marker = readMarker(body);
  if (marker) {
    deleteMarker(body);
    // 正常流程里 action=reject 且 blocked>0 已在 onRequest 拒绝；这里再兜底一次，
    // 不能拒绝时就把剩余图片全部移除。
    if (options.action === "reject" && marker.blocked > 0) {
      var rejected = rewriteBody(body, protocolOf(ctx), options);
      if (rejected.fallback) return safeFallback(body, ctx, options);
      return rejected.changes > 0 ? rejected.body : body;
    }
    return body;
  }

  // 没有钩子 marker：钩子未处理/失败/超时，全部移除（失败关闭）。
  deleteMarker(body);
  var result = rewriteBody(body, protocolOf(ctx), options);
  if (result.fallback) return safeFallback(body, ctx, options);
  return result.changes > 0 ? result.body : body;
}
