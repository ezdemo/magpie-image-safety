# magpie-image-safety

[Magpie](https://usemagpie.ai) 图片安全网关插件 + 自托管图片检测服务（Blood），一个仓库两件套：

- **`plugin/` — `magpie-image-stripper`**：Magpie 网关 hooks + middleware。请求发送前把每张图片发给检测后端，**只有 SFW 图片会保留发送**；NSFW、NSFL 或无法验证的图片被移除并替换为占位文本；可选 `action: "reject"` 拒绝整个请求。后端不可达 / 超时 / hooks 失败时失败关闭（移除全部图片）。
- **`service/` — `image-safety-service`**：Blood 0.0.25 编写的单文件 HTTP 图片分类服务（`/health`、`/classify`、`/ui`），ONNX Runtime 1.30.0 CPU + `OwenElliott/image-safety-classifier-xs` 三分类模型（NSFL / NSFW / SFW）。附 `Dockerfile`、Compose 与预构建 Linux x86-64 二进制；源码只有 Blood（`server/`）。

插件与检测服务配套使用；后端接口是简单的 multipart `POST /classify`，你也可以换成任何兼容实现。

## 在 Magpie 中安装插件

仓库根目录的 `package.json` 声明了 Magpie hooks 与 middleware（指向 `plugin/`），Magpie（≥ 0.1.7851，支持 async gateway hooks）可直接从 GitHub 仓库安装：

```sh
magpie plugin add github:ezdemo/magpie-image-safety
magpie plugin options magpie-image-stripper '{"backendUrl":"http://127.0.0.1:8765","action":"strip","placeholder":"[图片已移除]"}'
magpie plugin on magpie-image-stripper
```

也可以在 Magpie **Plugins → Add a plugin** 里填 GitHub 仓库地址，或在 Installed 的 Options JSON 中保存同样配置。`backendUrl` 可带或不带 `/classify` 后缀；默认 `http://127.0.0.1:8765`。

主要选项（完整说明见 [`plugin/README.md`](plugin/README.md)）：

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `action` | `"strip"` | `strip` 移除未通过图片继续发送；`reject` 整条请求返回 400 |
| `backendUrl` | `"http://127.0.0.1:8765"` | 检测服务地址 |
| `allowedLabels` | `["SFW"]` | 允许发送的标签 |
| `minScore` | `0` | 额外的标签概率下限（0 关闭） |
| `placeholder` | `"[图片已移除]"` | 被移除图片的占位文本 |
| `backendTimeoutMs` | `5000` | 单图下载/分类超时 |
| `cache` / `cacheMaxEntries` | `true` / `256` | 按图片 SHA-256 缓存结果 |
| `gatewayTimeoutMs` | `8000` | 异步 hook 总超时（超时后 middleware 移除全部图片） |

覆盖 `chat`、`responses`、`anthropic`、`gemini` 四种协议及工具结果中的图片块（base64 / data URL / http(s) URL）。拿不到字节的 `file_id`、`gs://` 等图片会直接移除。

## 启动检测后端

### 方式 A：Docker（推荐，x86_64 / amd64）

仓库已包含 `service/bin/safety-server-linux-x64`（内嵌 ONNX Runtime、模型、配置），可直接构建：

```bash
cd service
docker build -t image-safety-service:1.0.0 .
docker run -d --name image-safety-service --restart unless-stopped -p 8765:8765 image-safety-service:1.0.0
```

或者从本仓库的 [Releases](https://github.com/ezdemo/magpie-image-safety/releases) 下载单文件镜像，离线导入（适合 NAS / 内网机器）：

```bash
docker load -i image-safety-service-1.0.0-docker.tar.gz
docker run -d --name image-safety-service --restart unless-stopped -p 8765:8765 image-safety-service:1.0.0
```

Docker Compose 文件在 [`service/docker-compose.yml`](service/docker-compose.yml)：

```bash
cd service && docker compose up -d
```

### 方式 B：直接运行 Linux 单文件服务

```bash
./service/bin/safety-server-linux-x64 --host 0.0.0.0 --port 8765
# 或识别单张图片
./service/bin/safety-server-linux-x64 --image service/test-image.png
```

需要 glibc ≥ 2.34 与 `libstdc++6`（不支持 Alpine/musl）。

### 验证

```bash
curl http://127.0.0.1:8765/health
curl -X POST http://127.0.0.1:8765/classify -F "image=@service/test-image.png;type=image/png"
# 浏览器打开 http://127.0.0.1:8765/ui
```

## 安全与隐私说明

- 配置检测后端后，请求中的图片字节（包括插件下载的远端 `image_url` 内容）会被发送到该后端；请只在可信网络/可信后端间使用。
- 插件会下载请求中的 http(s) 图片再做检测；若 Magpie 网关对不可信客户端开放，需注意远程 URL 可能访问内网地址（SSRF 面），建议限制网关访问来源。
- 检测服务本身**无鉴权**，容器/服务监听 `0.0.0.0:8765` 时请用防火墙或反向代理保护，不要暴露公网。
- 插件默认失败关闭：后端异常、超时、返回无法解析或图片无法读取时，该图片会被移除而不会原样发送。

## 从源码构建

检测服务只包含 Blood 源码与模型，说明与构建步骤在 [`service/README.md`](service/README.md)：

- Linux x86-64 单文件服务：`service/build-server-linux.bat`（Windows 上 Blood 0.0.25 交叉编译；需要 `service/work/linux-toolchain/fetch-sysroot.sh` 生成 sysroot 与 ONNX Runtime 库）
- 导出 docker-archive：`service/export-docker-tar.ps1 -Gzip`

插件测试（无需依赖）：

```sh
cd plugin
node --test
```

## 目录

```
package.json               Magpie 插件清单（hooks / middleware 指向 plugin/）
plugin/                    Magpie 网关插件（hooks + middleware + 测试）
service/                   图片检测服务：Blood 源码、Dockerfile、预构建 Linux 二进制、模型与库
  server/                  Blood 服务源码 + ONNX Runtime C shim
  models/                  模型与 config.json
  bin/safety-server-linux-x64  预构建 Linux 单文件服务
  Dockerfile / docker-compose.yml / export-docker-tar.ps1
  build-*.bat / pack-*.ps1 / work/
LICENSE                    MIT
THIRD-PARTY-NOTICES.md     模型、ONNX Runtime 等第三方许可说明
```

## 许可

本仓库代码采用 MIT（见 [`LICENSE`](LICENSE)）。模型与第三方组件许可见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)。
