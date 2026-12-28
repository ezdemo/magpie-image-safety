# image-safety-service

自托管的图片安全三分类服务（`NSFL / NSFW / SFW`）：Blood 0.0.25 编写的单文件 HTTP 服务 + 内嵌网页控制台 `/ui`，模型与 ONNX Runtime 库已打包进二进制。供 [magpie-image-stripper](../plugin/README.md) 插件或其他客户端通过 HTTP 调用。

- 推理后端：ONNX Runtime 1.30.0 CPUExecutionProvider
- 模型：`OwenElliott/image-safety-classifier-xs`（ONNX，224×224，3 类）
- 仅 CPU、无外部云 API、无 Python 运行时依赖
- Linux x86-64 无界面服务（Docker / NAS / Linux 主机）

## 快速开始（Docker）

仓库已包含可直接构建的 Linux 二进制 `bin/safety-server-linux-x64`（43,980,527 字节，内嵌 `libonnxruntime.so`、模型和配置）：

```bash
cd service
docker build -t image-safety-service:1.0.0 .
docker run -d --name image-safety-service --restart unless-stopped -p 8765:8765 image-safety-service:1.0.0
```

或使用 Compose：

```bash
cd service
docker compose up -d
```

也可从本仓库的 GitHub Releases 下载预先导出的单文件镜像（`image-safety-service-1.0.0-docker.tar.gz` / `.tar`），离线导入：

```bash
docker load -i image-safety-service-1.0.0-docker.tar.gz
docker run -d --name image-safety-service --restart unless-stopped -p 8765:8765 image-safety-service:1.0.0
```

启动后：

```bash
curl http://127.0.0.1:8765/health
curl -X POST http://127.0.0.1:8765/classify -F "image=@test-image.png;type=image/png"
# 浏览器打开 http://127.0.0.1:8765/ui
```

> 仅支持 **x86_64 / amd64**，需要 glibc ≥ 2.34（不支持 Alpine/musl）。容器内监听 `0.0.0.0:8765` 且**无鉴权**，不要直接暴露公网。容器需要可写的 `/app`（写 `service.pid`）与 `/root/.cache`（释放内嵌的 `libonnxruntime.so`），因此不支持 `--read-only` 根文件系统。

## API

### `GET /health`

```json
{"status":"ok","model":"OwenElliott/image-safety-classifier-xs","model_version":"sha256:8c28c49d9075f3ad15ebdc2961f02d5b3f99be944815b848b49c9f0e6f3fb689","labels":["NSFL","NSFW","SFW"],"input_size":[3,224,224],"provider":"CPUExecutionProvider"}
```

### `POST /classify`

`multipart/form-data`，字段名 `image`：

```json
{"label":"SFW","probability":0.937679,"probabilities":{"NSFL":0.030406,"NSFW":0.031915,"SFW":0.937679},"model":"OwenElliott/image-safety-classifier-xs","model_version":"sha256:8c28c49d…f3fb689","elapsed_ms":7.8}
```

- `label`：概率最高的类别（`NSFL` / `NSFW` / `SFW`）
- `probability`：最高类别概率（6 位小数）
- `probabilities`：三个类别的完整概率
- `model_version`：模型文件 SHA-256
- `elapsed_ms`：服务端解码、缩放、推理耗时（毫秒）

错误统一返回 `{"error":"..."}`：

| 状态码 | 场景 |
| --- | --- |
| 400 | 缺少 `image` 字段、`image` 为空、重复 `image` 字段、空请求体、chunked 请求、缺少 boundary、multipart 格式错误 |
| 404 | 未知路径 |
| 405 | 路径正确但方法不对（附 `Allow`） |
| 413 | 上传超过 20 MiB（`upload exceeds 20 MiB limit`）或图片像素过多 |
| 415 | `Content-Type` 不是 `multipart/form-data` |
| 422 | 图片无法解码或格式不支持 |
| 500 | 推理失败等内部错误 |

### `GET /ui`

终端像素风网页控制台（自包含 HTML/CSS/JS，无外部请求），可查看状态与上传图片识别；`GET /ui/` 等价。

支持格式：PNG、JPEG（8-bit 顺序/渐进，YCbCr/RGB/CMYK）、GIF（首帧）、WebP（静态首帧）、BMP、QOI、PPM；不支持 TIFF、HEIC、AVIF。

## 构建

`bin/safety-server-linux-x64` 已随仓库提供，只有修改 Blood 源码后才需要重建。Linux 交叉构建需要：

- **Blood 0.0.25**（PATH 中可用）
- LLVM clang / lld
- jammy sysroot（`work/linux-toolchain/sysroot`，由 `work/linux-toolchain/fetch-sysroot.sh` 在 WSL 中生成并提取 `libonnxruntime.so`）
- `clang` 用于编译交叉包装器 `linux-clang-wrapper.c`

Windows 上执行：

```bat
build-server-linux.bat
```

脚本执行 `blood pkg lock` → `blood check` → 交叉编译到 `bin\safety-server-linux-x64` → `pack-linux.ps1` 追加 `assets\linux-x64\libonnxruntime.so`、模型与配置。

`export-docker-tar.ps1` 可将 `wslc` 构建/保存的 OCI 镜像转为经典 `docker save` 归档（`manifest.json` + `repositories` + 各层 `layer.tar`），支持 `-SkipBuild`、`-Gzip`；转换脚本为 `work/oci-to-docker-archive.py`。

## 模型与许可

- 模型 `OwenElliott/image-safety-classifier-xs`：微调权重 MIT；基座 SwiftFormer Apache-2.0。来源：<https://huggingface.co/OwenElliott/image-safety-classifier-xs>
- ONNX Runtime 1.30.0：MIT
- `server/c/onnxruntime_*.h`：来自 onnxruntime_go（MIT）
- 本仓库代码：MIT（见根目录 `LICENSE`）

## 已知限制

- 模型只做 `NSFL / NSFW / SFW` 三分类，不是通用内容审核；NSFL 训练样本偏少，可能误报或漏报，高风险场景请人工复核。
- 仅 CPU 推理；不启用 GPU。
- 单文件 Linux 二进制按 Ubuntu 22.04 glibc 2.35 链接，可在 Ubuntu 22.04+、Debian 12+ 等 glibc 2.34+ 发行版运行，不支持 musl/Alpine。打包后的二进制不要再经 `strip`、`objcopy` 改写，否则会破坏尾部内嵌载荷。
- 内嵌 HTTP 服务是单线程 reactor：请求逐个处理，ORT 推理期间会阻塞事件循环。
- 图片像素上限约 3200 万（`image has too many pixels`）。
- 不打印逐请求访问日志；标准输出仅有启动 `listening` JSON 与停止提示。
- 服务无鉴权；暴露到局域网或公网前请自行加访问控制（反向代理鉴权、防火墙仅允许受信主机等）。

## 目录

```
bin/safety-server-linux-x64       预构建 Linux x86-64 单文件服务（内嵌库/模型/配置）
Dockerfile                         ubuntu:22.04 + libstdc++6 + /app/safety-server
docker-compose.yml                 单服务 Compose 部署
export-docker-tar.ps1             OCI 布局 tar → 经典 docker-archive
server/package.blood              Blood 包清单（依赖 http、image 与 C shim ort_shim.c）
server/src/*.blood                Blood 服务源码：API(/health,/classify,/ui)、推理、预处理、EXIF、multipart、bundle
server/c/ort_shim.c + 头文件      ONNX Runtime C API 桥（Linux dlopen）
models/                           模型与 config.json
assets/linux-x64/libonnxruntime.so  ONNX Runtime 1.30.0 Linux x64 库
build-server-linux.bat / pack-linux.ps1   Linux 交叉构建与载荷打包
workspace.blood / package.lock    Blood workspace 与依赖锁定
work/linux-toolchain/             sysroot 获取脚本与 clang 交叉包装器源码
work/oci-to-docker-archive.py     OCI → docker-archive 转换器
test-image.png                    无害测试图
```
