"""Convert an OCI image layout tar (as written by `wslc save`) into a classic
docker-archive tar that `docker load -i` accepts on any Docker version
(manifest.json + repositories + <config>.json + <layer>/layer.tar).

Usage: python oci-to-docker-archive.py <oci.tar> <out.tar> [tag ...]
"""
import gzip
import hashlib
import io
import json
import sys
import tarfile
import time


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def load_json(t, name):
    return json.loads(t.extractfile(name).read().decode("utf-8"))


def add_bytes(tar, name, data, mode=0o644, mtime=0):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = mode
    info.mtime = mtime
    tar.addfile(info, io.BytesIO(data))


def main():
    if len(sys.argv) < 3:
        print("usage: oci-to-docker-archive.py <oci.tar> <out.tar> [tag ...]", file=sys.stderr)
        return 2
    src, dst = sys.argv[1], sys.argv[2]
    tags = sys.argv[3:] or ["image-safety-service:latest"]

    t = tarfile.open(src, "r:*")
    index = load_json(t, "index.json")
    desc = index["manifests"][0]
    if desc.get("mediaType") == "application/vnd.oci.image.index.v1+json":
        nested = load_json(t, "blobs/sha256/" + desc["digest"].split(":")[1])
        desc = nested["manifests"][0]
    manifest = load_json(t, "blobs/sha256/" + desc["digest"].split(":")[1])

    cfg_bytes = t.extractfile("blobs/sha256/" + manifest["config"]["digest"].split(":")[1]).read()
    cfg = json.loads(cfg_bytes.decode("utf-8"))
    diff_ids = cfg["rootfs"]["diff_ids"]
    layers = manifest["layers"]
    if len(layers) != len(diff_ids):
        raise SystemExit("layer count %d does not match rootfs.diff_ids %d" % (len(layers), len(diff_ids)))

    config_name = sha256_hex(cfg_bytes) + ".json"
    mtime = int(time.time())

    out = tarfile.open(dst, "w", format=tarfile.PAX_FORMAT)
    try:
        add_bytes(out, config_name, cfg_bytes, mtime=mtime)
        manifest_layers = []
        written = set()
        for i, layer in enumerate(layers):
            blob = t.extractfile("blobs/sha256/" + layer["digest"].split(":")[1]).read()
            if blob[:2] == b"\x1f\x8b":
                blob = gzip.decompress(blob)
            actual = "sha256:" + sha256_hex(blob)
            want = diff_ids[i]
            if actual != want:
                raise SystemExit("layer %d diff_id mismatch: %s != %s" % (i, actual, want))
            layer_hex = want.split(":")[1]
            layer_path = layer_hex + "/layer.tar"
            manifest_layers.append(layer_path)
            if layer_hex in written:
                continue
            written.add(layer_hex)
            dir_info = tarfile.TarInfo(layer_hex)
            dir_info.type = tarfile.DIRTYPE
            dir_info.mode = 0o755
            dir_info.mtime = mtime
            out.addfile(dir_info)
            info = tarfile.TarInfo(layer_path)
            info.size = len(blob)
            info.mode = 0o644
            info.mtime = mtime
            out.addfile(info, io.BytesIO(blob))

        manifest_json = [{"Config": config_name, "RepoTags": tags, "Layers": manifest_layers}]
        add_bytes(out, "manifest.json", json.dumps(manifest_json).encode("utf-8"), mtime=mtime)

        top = diff_ids[-1].split(":")[1]
        repos = {}
        for tag in tags:
            name, sep, version = tag.rpartition(":")
            if not sep or "/" in version:
                name, version = tag, "latest"
            repos.setdefault(name, {})[version] = top
        add_bytes(out, "repositories", json.dumps(repos).encode("utf-8"), mtime=mtime)
    finally:
        out.close()
        t.close()

    total = sum(1 for _ in manifest_layers)
    print("wrote %s: config %s, %d layers (%d unique), tags %s" % (dst, config_name, total, len(written), ", ".join(tags)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
