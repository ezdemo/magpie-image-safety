# magpie-image-stripper

Magpie 网关插件（异步 hooks + 同步 middleware）：发送前把请求里的图片交给图片安全检测后端分类，**只保留 SFW 图片继续发送**；NSFW / NSFL 或无法验证的图片从原位置移除并换成中文占位提示。文本、工具调用参数和其他非图片内容照常发送。

本插件是 [magpie-image-safety](../README.md) 仓库的一部分；检测后端是同仓库 `service/` 下的 `image-safety-service`（也可使用任何兼容 `/classify` 接口的服务）。

## 工作方式

1. **`image-stripper.hooks.js`**（异步 gateway hook，运行在 Bun 插件宿主）在请求路由前执行：
   - 遍历 `chat` / `responses` / `anthropic` / `gemini` 四种协议的请求体，包括工具结果中的图片块；
   - 对每张图片解析字节（data URL、base64、远端 http(s) URL）并 `POST <backendUrl>/classify`（multipart，字段 `image`）；
   - 判定通过（默认 `label === "SFW"`）的图片原样保留；其余图片在原位置替换为占位文本；
   - 给已检测的请求体写入内部标记 `__magpie_image_guard__`（`onProvider` 发送前会删掉，不会发给上游）。
2. **`image-stripper.middleware.js`**（同步 gateway middleware，运行在 moejs）紧随其后：
   - 看到有效标记：保留已通过检测的 SFW 图片；`action: "reject"` 且标记里有被拦图片时调用 `ctx.reject(400, message)` 拒绝整个请求；
   - 在 `onProvider` 发送前删除内部标记；
   - **没有标记**（hooks 被关闭、异常、超时或旧版本不支持）时，回退到旧行为：移除请求里的所有图片（失败关闭），不会把未检测图片原样放行。

失败的分类（后端不可达、超时、非 2xx、返回无法解析、`file_id` / `gs://` 等拿不到字节的图片、超过 20 MiB、无法解码等）一律视为未通过，不会发送。

## 配置后端

`backendUrl` 默认 `http://127.0.0.1:8765`（本地或容器映射出来的 image-safety-service 地址），可带或不带 `/classify` 后缀：

```sh
magpie plugin options magpie-image-stripper '{"backendUrl":"http://127.0.0.1:8765","action":"strip","placeholder":"[图片已移除]"}'
```

也可以在 Magpie **Plugins → Installed → magpie-image-stripper → Options** 中编辑同样的 JSON。修改从下一个请求起生效。

后端接口（与仓库内 `service/` 的 image-safety-service 一致）：

```
POST <backendUrl>/classify
Content-Type: multipart/form-data
字段 image = 图片字节（filename 任意）

200 → {"label":"SFW","probability":0.937679,
       "probabilities":{"NSFL":0.030406,"NSFW":0.031915,"SFW":0.937679}, ...}
```

## 选项

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `action` | `"strip"` | `strip`：移除未通过检测的图片后继续发送；`reject`：只要有一张图片未通过就拒绝整个请求（400） |
| `backendUrl` | `"http://127.0.0.1:8765"` | 图片检测后端地址；自动补 `/classify` |
| `placeholder` | `"[图片已移除]"` | 被移除图片在原位置替换成的文本；设为空字符串替换为空文本块 |
| `message` | `"图片未通过安全检测，请求已被 magpie-image-stripper 拒绝。"` | `action: "reject"` 时的错误信息 |
| `allowedLabels` | `["SFW"]` | 允许发送的标签列表（不区分大小写）；默认只有 `SFW` |
| `minScore` | `0` | 大于 0 时，还要求该标签概率不低于此值（0–1） |
| `backendTimeoutMs` | `5000` | 单张图片下载/分类请求超时（毫秒，100–30000） |
| `maxImageBytes` | `20971520` | 单张图片字节数上限（20 MiB，与后端上传上限一致） |
| `cache` | `true` | 按图片内容 SHA-256 缓存判定结果，避免同一张图每轮重复检测 |
| `cacheMaxEntries` | `256` | 判定缓存最大条数 |
| `maxDepth` | `80` | 内容遍历最大深度；超出时 hooks 放弃并由 middleware 兜底移除全部图片 |
| `maxNodes` | `100000` | 内容遍历最大节点数 |
| `gatewayTimeoutMs` | `8000` | 异步 hook 整体超时（毫秒，100–30000）；超时后 middleware 兜底移除全部图片 |

`package.json` 的 `magpie.options` 里已列出上面的默认值，Magpie 的 Options 编辑器会以此开头。

## 安装与启用

从 GitHub 添加（仓库根目录的 `package.json` 声明了 Magpie hooks 与 middleware）：

```sh
magpie plugin add github:ezdemo/magpie-image-safety
magpie plugin options magpie-image-stripper '{"backendUrl":"http://127.0.0.1:8765"}'
magpie plugin on magpie-image-stripper
```

或把本 `plugin/` 文件夹复制到本机，在 Magpie 的 **Plugins → Add a plugin** 里选择该文件夹，再在 Installed 中打开并设置 Options。

## 图片位置

| 协议 | 图片位置 |
| --- | --- |
| `chat` | `messages[].content[]` 中的 `image_url`（字符串或 `{url}` 对象、data URL / http(s) URL），包括 `role: "tool"` 消息内容 |
| `responses` | `input[].content[]` 中的 `input_image` / `image_url`，以及 `function_call_output.output` 中的图片内容 |
| `anthropic` | `messages[].content[]` 中的 `image`，支持 `source.type` 为 `base64`、`url`；`file` 因无法取字节会被移除；包括 `tool_result.content` |
| `gemini` | `contents[].parts[]` 中的 `inlineData`（base64）与 http(s) `fileData`；`gs://` 等无法取字节会被移除；包括 `functionResponse.response` 中的图片 |

音频等其他 MIME 不会被当作图片处理；普通字符串、文本块、`tool_use.input`、`function_call.arguments` 等工具调用参数保持原样。

## 测试

```sh
node --test
```

测试使用 Node.js 内置 `node:test`，不需要安装依赖：`image-stripper.test.js` 覆盖 middleware 及无 marker 兜底，`image-stripper.hooks.test.js` 用本地 mock 后端覆盖 SFW 保留 / NSFW / NSFL 移除、失败关闭、四种协议与工具结果、`reject`、缓存等。

已用 Magpie `0.1.7851` 沙箱网关 + 本地 mock 上游/后端做过端到端验证：SFW 图片在上游保留、NSFW 图片被替换为占位文本、内部 marker 未出现在上游请求体中；并在真实 image-safety-service 后端上验证了 `GET /health`、`POST /classify` 与图片保留/移除行为。
