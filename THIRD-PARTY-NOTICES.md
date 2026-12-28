# Third-party notices

This repository includes or depends on the following third-party components:

- **OwenElliott/image-safety-classifier-xs** — image safety classification model (NSFL / NSFW / SFW).
  Fine-tuned weights: MIT. Base architecture SwiftFormer: Apache-2.0.
  Source: https://huggingface.co/OwenElliott/image-safety-classifier-xs
  Included files: `service/models/image-safety-classifier-xs.onnx`,
  `service/models/image-safety-classifier-xs-config.json`.

- **ONNX Runtime 1.30.0** — Microsoft, MIT License.
  Source: https://github.com/microsoft/onnxruntime
  Included binary: `service/assets/linux-x64/libonnxruntime.so`.

- **onnxruntime_go C API headers** — MIT License.
  Source: https://github.com/yalue/onnxruntime_go
  Included files: `service/server/c/onnxruntime_c_api.h`,
  `service/server/c/onnxruntime_ep_c_api.h`,
  `service/server/c/onnxruntime_error_code.h`.

- **Ubuntu 22.04 base image** — used only by `service/Dockerfile`
  (`ubuntu:22.04`); the container installs `libstdc++6`.

- **Blood 0.0.25 toolchain/packages** — used to build the Blood sources;
  see `service/package.lock` for pinned dependencies and their sources.

The MIT License in the repository root applies to this repository's own code.
Third-party components remain under their respective licenses.
