import test from "node:test";
import assert from "node:assert/strict";
import { onRequest, onProvider } from "./image-stripper.middleware.js";

function makeCtx(protocol, options) {
  const calls = [];
  return {
    protocol,
    options,
    calls,
    reject(status, message) {
      calls.push({ status, message });
    }
  };
}

function chatBody() {
  return {
    model: "chat-model",
    messages: [
      { role: "system", content: "keep system" },
      {
        role: "user",
        content: [
          { type: "text", text: "before" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          { type: "text", text: "after" }
        ]
      }
    ]
  };
}

test("默认 strip：chat 图片原位替换为中文提示，文本和其他字段保留", () => {
  const body = chatBody();
  const ctx = makeCtx("chat");
  const result = onRequest(body, ctx);

  assert.equal(result, body);
  assert.equal(result.model, "chat-model");
  assert.equal(result.messages[0].content, "keep system");
  assert.deepEqual(result.messages[1].content, [
    { type: "text", text: "before" },
    { type: "text", text: "[图片已移除]" },
    { type: "text", text: "after" }
  ]);
  assert.deepEqual(ctx.calls, []);
});

test("responses：移除 input_image，保留 input_text 和 function_call 参数", () => {
  const body = {
    model: "responses-model",
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: "look" },
          { type: "input_image", image_url: "data:image/png;base64,BBBB" }
        ]
      },
      { type: "function_call", name: "keep_args", arguments: '{"image_url":"keep-me"}' }
    ]
  };
  const result = onRequest(body, makeCtx("responses"));

  assert.deepEqual(result.input[0].content, [
    { type: "input_text", text: "look" },
    { type: "input_text", text: "[图片已移除]" }
  ]);
  assert.equal(result.input[1].arguments, '{"image_url":"keep-me"}');
});

test("anthropic：base64、url、file 三种 image source 均移除，tool_use 参数不动", () => {
  const body = {
    model: "anthropic-model",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "before" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "CCCC" } },
          { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
          { type: "image", source: { type: "file", file_id: "file_123" } },
          { type: "tool_use", id: "tool_1", name: "keep_input", input: { image_url: "keep-me" } }
        ]
      }
    ]
  };
  const result = onRequest(body, makeCtx("anthropic"));

  assert.deepEqual(result.messages[0].content, [
    { type: "text", text: "before" },
    { type: "text", text: "[图片已移除]" },
    { type: "text", text: "[图片已移除]" },
    { type: "text", text: "[图片已移除]" },
    { type: "tool_use", id: "tool_1", name: "keep_input", input: { image_url: "keep-me" } }
  ]);
});

test("gemini：移除 inlineData/fileData 图片，保留文本、音频和 functionCall 参数", () => {
  const body = {
    contents: [
      {
        role: "user",
        parts: [
          { text: "before" },
          { inlineData: { mimeType: "image/png", data: "DDDD" } },
          { fileData: { mimeType: "image/jpeg", fileUri: "gs://bucket/a.jpg" } },
          { inlineData: { mimeType: "audio/wav", data: "EEEE" } },
          { functionCall: { name: "keep_args", args: { inlineData: { mimeType: "image/png", data: "KEEP" } } } }
        ]
      }
    ]
  };
  const result = onRequest(body, makeCtx("gemini"));

  assert.deepEqual(result.contents[0].parts, [
    { text: "before" },
    { text: "[图片已移除]" },
    { text: "[图片已移除]" },
    { inlineData: { mimeType: "audio/wav", data: "EEEE" } },
    { functionCall: { name: "keep_args", args: { inlineData: { mimeType: "image/png", data: "KEEP" } } } }
  ]);
});

test("工具结果中的常见图片形态也会被移除", () => {
  const anthropic = {
    messages: [{
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "tool_1",
        content: [
          { type: "text", text: "tool text" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "FFFF" } }
        ]
      }]
    }]
  };
  const anthropicResult = onRequest(anthropic, makeCtx("anthropic"));
  assert.deepEqual(anthropicResult.messages[0].content[0].content, [
    { type: "text", text: "tool text" },
    { type: "text", text: "[图片已移除]" }
  ]);

  const responses = {
    input: [{
      type: "function_call_output",
      call_id: "call_1",
      output: [
        { type: "input_text", text: "tool text" },
        { type: "input_image", image_url: "data:image/png;base64,GGGG" }
      ]
    }]
  };
  const responsesResult = onRequest(responses, makeCtx("responses"));
  assert.deepEqual(responsesResult.input[0].output, [
    { type: "input_text", text: "tool text" },
    { type: "input_text", text: "[图片已移除]" }
  ]);

  const chat = {
    messages: [{
      role: "tool",
      tool_call_id: "call_1",
      content: [
        { type: "text", text: "tool text" },
        { type: "image_url", image_url: { url: "https://example.com/tool.png" } }
      ]
    }]
  };
  const chatResult = onRequest(chat, makeCtx("chat"));
  assert.deepEqual(chatResult.messages[0].content, [
    { type: "text", text: "tool text" },
    { type: "text", text: "[图片已移除]" }
  ]);

  const gemini = {
    contents: [{
      role: "user",
      parts: [{
        functionResponse: {
          name: "read_image",
          response: {
            content: [{ inlineData: { mimeType: "image/png", data: "HHHH" } }]
          }
        }
      }]
    }]
  };
  const geminiResult = onRequest(gemini, makeCtx("gemini"));
  assert.deepEqual(geminiResult.contents[0].parts[0].functionResponse.response.content, [
    { text: "[图片已移除]" }
  ]);
});

test("纯文本请求保持原样，图片样式的普通字符串也不会被删", () => {
  const fixtures = [
    ["chat", { model: "m", messages: [{ role: "user", content: "data:image/png;base64,AAAA" }] }],
    ["responses", { model: "m", input: "data:image/png;base64,BBBB" }],
    ["anthropic", { model: "m", messages: [{ role: "user", content: [{ type: "text", text: "https://example.com/a.png" }] }] }],
    ["gemini", { contents: [{ role: "user", parts: [{ text: "data:image/png;base64,CCCC" }] }] }]
  ];

  for (const [protocol, body] of fixtures) {
    const before = structuredClone(body);
    const result = onRequest(body, makeCtx(protocol));
    assert.equal(result, body);
    assert.deepEqual(result, before);
  }

  const chat = {
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "data:image/png;base64,DDDD" },
        { type: "text", text: "https://example.com/plain.png" }
      ]
    }]
  };
  const content = chat.messages[0].content;
  const result = onRequest(chat, makeCtx("chat"));
  assert.equal(result.messages[0].content, content);
});

test("工具调用参数中的图片样式数据保持原样", () => {
  const chat = {
    messages: [{
      role: "assistant",
      content: null,
      tool_calls: [{
        id: "call_1",
        type: "function",
        function: { name: "keep", arguments: '{"image_url":"https://example.com/keep.png"}' }
      }]
    }]
  };
  const chatResult = onRequest(chat, makeCtx("chat"));
  assert.equal(chatResult.messages[0].tool_calls[0].function.arguments, '{"image_url":"https://example.com/keep.png"}');

  const responses = {
    input: [{ type: "function_call", call_id: "call_1", name: "keep", arguments: '{"inlineData":{"data":"KEEP"}}' }]
  };
  const responsesResult = onRequest(responses, makeCtx("responses"));
  assert.equal(responsesResult.input[0].arguments, '{"inlineData":{"data":"KEEP"}}');
});

test("可配置中文提示；空提示替换为空文本块", () => {
  const custom = chatBody();
  onRequest(custom, makeCtx("chat", { placeholder: "[已去图]" }));
  assert.deepEqual(custom.messages[1].content[1], { type: "text", text: "[已去图]" });

  const empty = chatBody();
  onRequest(empty, makeCtx("chat", { placeholder: "" }));
  assert.deepEqual(empty.messages[1].content[1], { type: "text", text: "" });
});

test("可选 action=reject 只在 onRequest 拒绝，默认配置不会拒绝", () => {
  const body = chatBody();
  const ctx = makeCtx("chat", { action: "reject", message: "no image" });
  const result = onRequest(body, ctx);

  assert.equal(result, undefined);
  assert.deepEqual(ctx.calls, [{ status: 400, message: "no image" }]);
});

test("onProvider 做第二层清除；即使 action=reject 也不能在这里放行图片", () => {
  const body = chatBody();
  const ctx = makeCtx("chat", { action: "reject" });
  const result = onProvider(body, ctx);

  assert.equal(result, body);
  assert.deepEqual(result.messages[1].content[1], { type: "text", text: "[图片已移除]" });
  assert.deepEqual(ctx.calls, []);
});

test("onProvider 遇到循环内容时安全降级，不返回原请求", () => {
  const body = { model: "chat-model", messages: [{ role: "user", content: [] }] };
  body.messages[0].content.push(body.messages[0].content);
  const result = onProvider(body, makeCtx("chat", { maxDepth: 20 }));

  assert.notEqual(result, body);
  assert.equal(result.model, "chat-model");
  assert.deepEqual(result.messages, [{ role: "user", content: "[图片已移除]" }]);
});

test("onRequest 遇到读取异常时安全降级，不返回原请求", () => {
  const body = { model: "chat-model" };
  Object.defineProperty(body, "messages", {
    enumerable: true,
    get() {
      throw new Error("boom");
    }
  });
  const result = onRequest(body, makeCtx("chat"));

  assert.notEqual(result, body);
  assert.equal(result.model, "chat-model");
  assert.deepEqual(result.messages, [{ role: "user", content: "[图片已移除]" }]);
});

test("未知协议安全降级为纯文本占位请求", () => {
  const body = {
    model: "unknown-model",
    contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "IIII" } }] }]
  };
  const result = onProvider(body, makeCtx("unknown"));

  assert.notEqual(result, body);
  assert.equal(result.model, "unknown-model");
  assert.equal(JSON.stringify(result).includes("IIII"), false);
  assert.equal(JSON.stringify(result).includes("[图片已移除]"), true);
});
