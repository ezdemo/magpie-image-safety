# Linux x86-64 headless image for the image-safety service (single self-contained binary).
# Build from the service folder:
#   docker build -t image-safety-service .
#   docker run --rm -p 8765:8765 image-safety-service
# The binary is linked against glibc 2.35 (Ubuntu 22.04 sysroot); the bundled
# libonnxruntime.so needs libstdc++6 and libgcc-s1.
FROM ubuntu:22.04

RUN apt-get update \
    && apt-get install -y --no-install-recommends libstdc++6 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY bin/safety-server-linux-x64 /app/safety-server
RUN chmod +x /app/safety-server

EXPOSE 8765
ENTRYPOINT ["/app/safety-server", "--host", "0.0.0.0", "--port", "8765"]
