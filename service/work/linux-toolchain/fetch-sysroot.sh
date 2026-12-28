#!/usr/bin/env bash
# Fetches the Linux x86-64 build inputs on Windows + WSL (Ubuntu 22.04+):
#   1. glibc/gcc sysroot from Ubuntu 22.04 (jammy) debs -> work/linux-toolchain/sysroot
#      (libc6-dev, libc6, linux-libc-dev, libgcc-11-dev, libgcc-s1; linking against jammy
#      keeps the binary runnable on glibc 2.34+)
#   2. ONNX Runtime 1.30.0 Linux x64 library from the official PyPI wheel (manylinux_2_28)
#      -> assets/linux-x64/libonnxruntime.so
# Run inside WSL from anywhere:  bash work/linux-toolchain/fetch-sysroot.sh
# Needs curl, dpkg-deb, python3 and network access to archive.ubuntu.com and the PyPI mirror.
set -euo pipefail

TOOL_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$TOOL_DIR/../.." && pwd)"
WORK="$HOME/linux-sysroot-build"
UBUNTU="http://archive.ubuntu.com/ubuntu"
ORT_WHEEL_URL="https://mirrors.aliyun.com/pypi/packages/34/35/e7f862dbacbc99fadd9b14a614e49c99bf0f35fd9927a82f096e3de33531/onnxruntime-1.30.0-cp312-cp312-manylinux_2_28_x86_64.whl"
ORT_WHEEL_SHA256="fa688e7891a6aa206636fe7372e27ee75fd17713289f6b4fc7b190e0a7de9328"

rm -rf "$WORK"
mkdir -p "$WORK/debs" "$WORK/root" "$WORK/ort"
cd "$WORK"

echo "== fetching jammy package indexes"
for suite in jammy jammy-updates jammy-security; do
  curl -fsSL -m 120 "$UBUNTU/dists/$suite/main/binary-amd64/Packages.xz" -o "Packages_$suite.xz" || true
done

python3 - <<'PY'
import json, lzma, os, re
want = {"libc6-dev", "libc6", "linux-libc-dev", "libgcc-11-dev", "libgcc-s1"}
pkgs = {}
for suite in ["jammy", "jammy-updates", "jammy-security"]:
    path = f"Packages_{suite}.xz"
    if not os.path.exists(path):
        continue
    for block in lzma.open(path, "rt", encoding="utf-8", errors="replace").read().split("\n\n"):
        m = re.search(r"^Package: (\S+)$", block, re.M)
        if not m or m.group(1) not in want:
            continue
        f = re.search(r"^Filename: (\S+)$", block, re.M)
        v = re.search(r"^Version: (\S+)$", block, re.M)
        pkgs[m.group(1)] = [v.group(1), f.group(1)]
missing = want - set(pkgs)
if missing:
    raise SystemExit(f"missing packages: {sorted(missing)}")
for name, (ver, fn) in sorted(pkgs.items()):
    print(name, ver, fn)
json.dump(pkgs, open("pkgs.json", "w"))
PY

python3 -c 'import json; [print(v[1]) for v in json.load(open("pkgs.json")).values()]' | while read -r file; do
  echo "== fetching $file"
  curl -fsSL -m 180 "$UBUNTU/$file" -o "debs/$(basename "$file")"
done

for d in debs/*.deb; do dpkg-deb -x "$d" root; done

echo "== copying sysroot to $TOOL_DIR/sysroot"
SYSROOT_DST="$TOOL_DIR/sysroot" SYSROOT_SRC="$WORK/root" python3 - <<'PY'
import os, shutil
src_root = os.environ["SYSROOT_SRC"]
dst_root = os.environ["SYSROOT_DST"]
if os.path.exists(dst_root):
    shutil.rmtree(dst_root)
os.makedirs(dst_root)
copied = 0
skipped = []
for dirpath, _dirnames, filenames in os.walk(src_root):
    rel = os.path.relpath(dirpath, src_root)
    out_dir = dst_root if rel == "." else os.path.join(dst_root, rel)
    os.makedirs(out_dir, exist_ok=True)
    # Windows filesystems are case-insensitive; keep the first spelling of colliding kernel headers.
    lower = set(n.lower() for n in os.listdir(out_dir))
    for name in filenames:
        real = os.path.realpath(os.path.join(dirpath, name))
        if not os.path.exists(real) or os.path.isdir(real) or name.lower() in lower:
            skipped.append(os.path.join(rel, name))
            continue
        shutil.copyfile(real, os.path.join(out_dir, name))
        lower.add(name.lower())
        copied += 1
print(f"copied {copied} files, skipped {len(skipped)}")
PY

echo "== fetching ONNX Runtime 1.30.0 Linux x64 library"
cd "$WORK/ort"
if [ ! -f onnxruntime.whl ] || ! echo "$ORT_WHEEL_SHA256  onnxruntime.whl" | sha256sum -c - >/dev/null 2>&1; then
  curl -fsSL -m 300 "$ORT_WHEEL_URL" -o onnxruntime.whl
fi
echo "$ORT_WHEEL_SHA256  onnxruntime.whl" | sha256sum -c -
python3 - <<'PY'
import zipfile
z = zipfile.ZipFile("onnxruntime.whl")
z.extract("onnxruntime/capi/libonnxruntime.so.1.30.0", "unpacked")
PY
mkdir -p "$ROOT/assets/linux-x64"
cp unpacked/onnxruntime/capi/libonnxruntime.so.1.30.0 "$ROOT/assets/linux-x64/libonnxruntime.so"
ls -la "$ROOT/assets/linux-x64/libonnxruntime.so"
sha256sum "$ROOT/assets/linux-x64/libonnxruntime.so"
echo "done"
