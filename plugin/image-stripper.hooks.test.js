import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { onRequest as hookRequest, __test } from "./image-stripper.hooks.js";
import { onRequest as middlewareRequest, onProvider as middlewareProvider } from "./image-stripper.middleware.js";

const MARKER = "__magpie_image_guard__";

function b64(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

function dataUrl(text, mime = "image/png") {
  return `data:${mime};base64,${b64(text)}`;
}

function verdictFor(text) {
  if (text.includes("SAFE_IMAGE")) {
    return { label: "SFW", probability: 0.95, probabilities: { SFW: 0.95, NSFW: 0.03, NSFL: 0.02 } };
  }
  if (text.includes("NSFW_IMAGE")) {
    return { label: "NSFW", probability: 0.91, probabilities: { SFW: 0.06, NSFW: 0.91, NSFL: 0.03 } };
  }
  if (text.includes("NSFL_IMAGE")) {
    return { label: "NSFL", probability: 0.89, probabilities: { SFW: 0.05, NSFW: 0.06, NSFL: 0.89 } };
  }
  return { label: "SFW", probability: 0.9, probabilities: { SFW: 0.9, NSFW: 0.05, NSFL: 0.05 } };
}

async function withBackend(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    requests.push({ url: req.url, method: req.method, headers: req.headers, body });
    try {
      await handler(req, res, body);
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e) }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function json(res, status, data) {
  const payload = Buffer.from(JSON.stringify(data));
  res.writeHead(status, { "content-type": "application/json", "content-length": String(payload.length) });
  res.end(payload);
}

function makeCtx(protocol, options, extra = {}) {
  const calls = [];
  return {
    protocol,
    options,
    calls,
    ...extra,
    reject(status, message) {
      calls.push({ status, message });
    }
  };
}

function chatWithImages(...urls) {
  return {
    model: "chat-model",
    messages: [
      { role: "system", content: "keep system" },
      {
        role: "user",
        content: [
          { type: "text", text: "before" },
          ...urls.map((url) => ({ type: "image_url", image_url: { url } })),
          { type: "text", text: "after" }
        ]
      }
    ]
  };
}

test("hook: 只保留 SFW 图片，NSFW/NSFL 原位替换为占位，并标记已检测", async () => {
  __test.clearCache();
  const backend = await withBackend((req, res, body) => {
    json(res, 200, verdictFor(body.toString("latin1")));
  });
  try {
    const body = chatWithImages(
      dataUrl("SAFE_IMAGE"),
      dataUrl("NSFW_IMAGE"),
      dataUrl("NSFL_IMAGE")
    );
    const options = { backendUrl: backend.url, placeholder: "[已移除]" };
    const result = await hookRequest(body, makeCtx("chat", options));

    assert.notEqual(result, body);
    assert.deepEqual(result.messages[1].content, [
      { type: "text", text: "before" },
      { type: "image_url", image_url: { url: dataUrl("SAFE_IMAGE") } },
      { type: "text", text: "[已移除]" },
      { type: "text", text: "[已移除]" },
      { type: "text", text: "after" }
    ]);
    assert.equal(result.messages[0].content, "keep system");
    assert.deepEqual(result[MARKER], { guard: "magpie-image-stripper", v: 1, images: 3, blocked: 2 });
    assert.equal(backend.requests.length, 3);
    for (const r of backend.requests) {
      assert.equal(r.url, "/classify");
      assert.equal(r.method, "POST");
      assert.match(String(r.headers["content-type"]), /^multipart\/form-data; boundary=/);
      assert.match(r.body.toString("latin1"), /name="image"/);
    }

    // 与中间件串起来：onRequest 放行 marker，onProvider 删除 marker 后 SFW 图片仍在。
    const ctx = makeCtx("chat", options);
    const afterRequest = middlewareRequest(result, ctx);
    assert.equal(afterRequest, result);
    assert.deepEqual(ctx.calls, []);
    const finalBody = middlewareProvider(afterRequest, ctx);
    assert.equal(finalBody[MARKER], undefined);
    assert.equal(finalBody.messages[1].content[1].type, "image_url");
    assert.equal(finalBody.messages[1].content[2].text, "[已移除]");
  } finally {
    await backend.close();
  }
});

test("hook: 后端不可达/返回错误时失败关闭，移除所有图片", async () => {
  __test.clearCache();
  const backend = await withBackend((req, res) => json(res, 500, { error: "boom" }));
  try {
    const body = chatWithImages(dataUrl("SAFE_IMAGE"), dataUrl("NSFW_IMAGE"));
    const result = await hookRequest(body, makeCtx("chat", { backendUrl: backend.url, placeholder: "" }));
    assert.deepEqual(result.messages[1].content, [
      { type: "text", text: "before" },
      { type: "text", text: "" },
      { type: "text", text: "" },
      { type: "text", text: "after" }
    ]);
    assert.equal(result[MARKER].blocked, 2);
  } finally {
    await backend.close();
  }

  // 连不上的端口：重试在 100ms 超时内失败，仍全部移除。
  const body = chatWithImages(dataUrl("SAFE_IMAGE"));
  const result = await hookRequest(body, makeCtx("chat", { backendUrl: "http://127.0.0.1:1", backendTimeoutMs: 100 }));
  assert.equal(result.messages[1].content[1].text, "[图片已移除]");
  assert.equal(result[MARKER].blocked, 1);
});

test("hook: action=reject 时 blocked>0 由中间件拒绝，全部 SFW 时放行", async () => {
  __test.clearCache();
  const backend = await withBackend((req, res, body) => json(res, 200, verdictFor(body.toString("latin1"))));
  try {
    const options = { action: "reject", backendUrl: backend.url, message: "no bad images" };
    const bad = await hookRequest(chatWithImages(dataUrl("NSFW_IMAGE")), makeCtx("chat", options));
    const badCtx = makeCtx("chat", options);
    const rejected = middlewareRequest(bad, badCtx);
    assert.equal(rejected, undefined);
    assert.deepEqual(badCtx.calls, [{ status: 400, message: "no bad images" }]);

    const good = await hookRequest(chatWithImages(dataUrl("SAFE_IMAGE")), makeCtx("chat", options));
    const goodCtx = makeCtx("chat", options);
    const allowed = middlewareRequest(good, goodCtx);
    assert.equal(allowed, good);
    assert.deepEqual(goodCtx.calls, []);
    const finalBody = middlewareProvider(allowed, goodCtx);
    assert.equal(finalBody[MARKER], undefined);
    assert.equal(finalBody.messages[1].content[1].type, "image_url");
  } finally {
    await backend.close();
  }
});

test("hook: 纯文本请求不改写、不加 marker、不调用后端", async () => {
  __test.clearCache();
  const backend = await withBackend((req, res) => json(res, 200, verdictFor("")));
  try {
    const body = { model: "m", messages: [{ role: "user", content: "data:image/png;base64,AAAA" }] };
    const result = await hookRequest(body, makeCtx("chat", { backendUrl: backend.url }));
    assert.equal(result, undefined);
    assert.equal(backend.requests.length, 0);
    assert.deepEqual(body, { model: "m", messages: [{ role: "user", content: "data:image/png;base64,AAAA" }] });
  } finally {
    await backend.close();
  }
});

test("hook: 覆盖 anthropic / responses / gemini 的内嵌、URL 与工具结果图片", async () => {
  __test.clearCache();
  const backend = await withBackend(async (req, res, body) => {
    if (req.url === "/safe.png") {
      const payload = Buffer.from("SAFE_IMAGE", "utf8");
      res.writeHead(200, { "content-type": "image/png", "content-length": String(payload.length) });
      res.end(payload);
      return;
    }
    if (req.url === "/bad.png") {
      const payload = Buffer.from("NSFW_IMAGE", "utf8");
      res.writeHead(200, { "content-type": "image/png", "content-length": String(payload.length) });
      res.end(payload);
      return;
    }
    json(res, 200, verdictFor(body.toString("latin1")));
  });
  try {
    const options = { backendUrl: backend.url, placeholder: "[已移除]" };

    const anthropic = {
      model: "claude",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "a" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: b64("SAFE_IMAGE") } },
          { type: "image", source: { type: "url", url: `${backend.url}/bad.png` } },
          { type: "image", source: { type: "file", file_id: "file_unsupported" } },
          { type: "tool_use", id: "tool_1", name: "keep_input", input: { image_url: "keep-me" } }
        ]
      }]
    };
    const anthResult = await hookRequest(anthropic, makeCtx("anthropic", options));
    assert.equal(anthResult.messages[0].content[1].type, "image");
    assert.deepEqual(anthResult.messages[0].content[2], { type: "text", text: "[已移除]" });
    assert.deepEqual(anthResult.messages[0].content[3], { type: "text", text: "[已移除]" });
    assert.deepEqual(anthResult.messages[0].content[4], {
      type: "tool_use", id: "tool_1", name: "keep_input", input: { image_url: "keep-me" }
    });
    assert.equal(anthResult[MARKER].images, 3);
    assert.equal(anthResult[MARKER].blocked, 2);

    const responses = {
      model: "resp",
      input: [
        { role: "user", content: [
          { type: "input_text", text: "look" },
          { type: "input_image", image_url: dataUrl("SAFE_IMAGE") },
          { type: "input_image", image_url: dataUrl("NSFL_IMAGE") }
        ] },
        { type: "function_call", name: "keep_args", arguments: '{"image_url":"keep-me"}' },
        { type: "function_call_output", call_id: "call_1", output: [
          { type: "input_text", text: "tool" },
          { type: "input_image", image_url: dataUrl("NSFW_IMAGE") }
        ] }
      ]
    };
    const respResult = await hookRequest(responses, makeCtx("responses", options));
    assert.equal(respResult.input[0].content[1].type, "input_image");
    assert.deepEqual(respResult.input[0].content[2], { type: "input_text", text: "[已移除]" });
    assert.equal(respResult.input[1].arguments, '{"image_url":"keep-me"}');
    assert.deepEqual(respResult.input[2].output, [
      { type: "input_text", text: "tool" },
      { type: "input_text", text: "[已移除]" }
    ]);
    assert.equal(respResult[MARKER].images, 3);
    assert.equal(respResult[MARKER].blocked, 2);

    const gemini = {
      contents: [{
        role: "user",
        parts: [
          { text: "a" },
          { inlineData: { mimeType: "image/png", data: b64("SAFE_IMAGE") } },
          { fileData: { mimeType: "image/png", fileUri: `${backend.url}/bad.png` } },
          { inlineData: { mimeType: "audio/wav", data: b64("NSFW_IMAGE") } },
          { functionCall: { name: "keep_args", args: { inlineData: { mimeType: "image/png", data: "KEEP" } } } },
          { functionResponse: { name: "read", response: {
            content: [{ inlineData: { mimeType: "image/png", data: b64("NSFL_IMAGE") } }]
          } } }
        ]
      }]
    };
    const gemResult = await hookRequest(gemini, makeCtx("gemini", options));
    assert.deepEqual(gemResult.contents[0].parts[0], { text: "a" });
    assert.equal(gemResult.contents[0].parts[1].inlineData.data, b64("SAFE_IMAGE"));
    assert.deepEqual(gemResult.contents[0].parts[2], { text: "[已移除]" });
    assert.deepEqual(gemResult.contents[0].parts[3], { inlineData: { mimeType: "audio/wav", data: b64("NSFW_IMAGE") } });
    assert.deepEqual(gemResult.contents[0].parts[4], {
      functionCall: { name: "keep_args", args: { inlineData: { mimeType: "image/png", data: "KEEP" } } }
    });
    assert.deepEqual(gemResult.contents[0].parts[5].functionResponse.response.content, [{ text: "[已移除]" }]);
    assert.equal(gemResult[MARKER].images, 3);
    assert.equal(gemResult[MARKER].blocked, 2);
  } finally {
    await backend.close();
  }
});

test("hook: chat 工具结果和 file_id / gs:// 等不可检测图片被移除", async () => {
  __test.clearCache();
  const backend = await withBackend((req, res, body) => json(res, 200, verdictFor(body.toString("latin1"))));
  try {
    const options = { backendUrl: backend.url };
    const chat = {
      messages: [
        { role: "tool", tool_call_id: "call_1", content: [
          { type: "text", text: "tool text" },
          { type: "image_url", image_url: { url: dataUrl("SAFE_IMAGE") } },
          { type: "image_url", image_url: { url: dataUrl("NSFW_IMAGE") } }
        ] },
        { role: "user", content: [
          { type: "input_image", file_id: "file_123" }
        ] }
      ]
    };
    const result = await hookRequest(chat, makeCtx("chat", options));
    assert.equal(result.messages[0].content[1].type, "image_url");
    assert.deepEqual(result.messages[0].content[2], { type: "text", text: "[图片已移除]" });
    assert.deepEqual(result.messages[1].content[0], { type: "text", text: "[图片已移除]" });
    assert.equal(result[MARKER].blocked, 2);
  } finally {
    await backend.close();
  }
});

test("hook: allowedLabels 与 minScore 判定", () => {
  const opts = { allowedLabels: ["SFW"], minScore: 0 };
  assert.equal(__test.verdictAllows({ label: "SFW", probability: 0.9 }, opts), true);
  assert.equal(__test.verdictAllows({ label: "NSFW", probability: 0.9 }, opts), false);
  assert.equal(__test.verdictAllows({ label: "NSFL", probability: 0.9 }, opts), false);
  assert.equal(__test.verdictAllows({ probabilities: { SFW: 0.6, NSFW: 0.3, NSFL: 0.1 } }, opts), true);
  assert.equal(__test.verdictAllows({ label: "SFW", probability: 0.55 }, { allowedLabels: ["SFW"], minScore: 0.8 }), false);
  assert.equal(__test.verdictAllows({ label: "SFW", probability: 0.85 }, { allowedLabels: ["SFW"], minScore: 0.8 }), true);
  assert.equal(__test.verdictAllows({}, opts), false);
  assert.equal(__test.classifyEndpoint("http://127.0.0.1:8765/"), "http://127.0.0.1:8765/classify");
  assert.equal(__test.classifyEndpoint("http://127.0.0.1:8765/classify"), "http://127.0.0.1:8765/classify");
  assert.equal(__test.classifyEndpoint("not a url"), null);
});

test("hook: 相同图片内容命中缓存，不重复请求后端", async () => {
  __test.clearCache();
  const backend = await withBackend((req, res, body) => json(res, 200, verdictFor(body.toString("latin1"))));
  try {
    const options = { backendUrl: backend.url };
    const first = await hookRequest(chatWithImages(dataUrl("NSFW_IMAGE")), makeCtx("chat", options));
    const second = await hookRequest(chatWithImages(dataUrl("NSFW_IMAGE")), makeCtx("chat", options));
    assert.equal(first[MARKER].blocked, 1);
    assert.equal(second[MARKER].blocked, 1);
    assert.equal(backend.requests.length, 1);
  } finally {
    await backend.close();
  }
});

test("middleware: 无 marker 时旧兜底仍然移除全部图片；伪造 marker 无效", () => {
  const body = chatWithImages(dataUrl("SAFE_IMAGE"));
  const result = middlewareRequest(body, makeCtx("chat"));
  assert.equal(result.messages[1].content[1].text, "[图片已移除]");

  const forged = chatWithImages(dataUrl("SAFE_IMAGE"));
  forged[MARKER] = { guard: "something-else", v: 1, images: 1, blocked: 0 };
  const stripped = middlewareRequest(forged, makeCtx("chat"));
  assert.equal(stripped.messages[1].content[1].text, "[图片已移除]");
  assert.equal(stripped[MARKER], undefined);
});
