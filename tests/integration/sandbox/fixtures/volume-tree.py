"""usage: python3 volume-tree.py fill <root> <files>
       python3 volume-tree.py manifest <root> [--meta-only]

fill writes a deterministic tree: 1000 files per directory, varied sizes, owners
and modes, and 15 symlinks per directory. 200000 files give 203200 entries.
manifest prints {"entries", "meta", "content"} as JSON; the hashes cover every
entry below <root>, in sorted order. --meta-only skips reading file contents."""

import hashlib
import json
import os
import sys

PER_DIR = 1000
MODES = (0o644, 0o600, 0o755, 0o640)
# A 64 KiB pattern; each file is a slice of it at its own offset, so contents differ.
PATTERN = bytes((i * 131 + 7) % 251 for i in range(1 << 16)) * 2


def fill(root, files):
    for i in range(files):
        d = os.path.join(root, "d%03d" % (i // PER_DIR))
        if i % PER_DIR == 0:
            os.makedirs(d, exist_ok=True)
            os.chown(d, 1000 + (i // PER_DIR) % 2, 1000)
        name = "f%06d" % i
        path = os.path.join(d, name)
        size = (i * 7919) % 40960
        off = (i * 104729) % (1 << 16)
        with open(path, "wb") as f:
            f.write(PATTERN[off:off + size])
        os.chmod(path, MODES[i % len(MODES)])
        os.chown(path, 1000 + i % 3, 1000 + i % 5)
        # Symlink owners are not stored on volumes (ENG-6709), so links keep the default owner.
        if (i % PER_DIR) % 67 == 0:
            os.symlink(name, os.path.join(d, "l%06d" % i))


def manifest(root, meta_only):
    entries = 0
    meta = hashlib.sha256()
    content = hashlib.sha256()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(dirnames + filenames):
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root)
            st = os.lstat(path)
            entries += 1
            if os.path.islink(path):
                meta.update(("%s l %s\n" % (rel, os.readlink(path))).encode())
                continue
            kind = "d" if os.path.isdir(path) else "f"
            size = st.st_size if kind == "f" else 0
            meta.update(("%s %s %o %d:%d %d\n" % (rel, kind, st.st_mode & 0o7777, st.st_uid, st.st_gid, size)).encode())
            if kind == "f" and not meta_only:
                content.update(rel.encode() + b"\0")
                with open(path, "rb") as f:
                    content.update(f.read())
    out = {"entries": entries, "meta": meta.hexdigest()}
    if not meta_only:
        out["content"] = content.hexdigest()
    print(json.dumps(out))


if __name__ == "__main__":
    if len(sys.argv) >= 4 and sys.argv[1] == "fill":
        fill(sys.argv[2], int(sys.argv[3]))
    elif len(sys.argv) >= 3 and sys.argv[1] == "manifest":
        manifest(sys.argv[2], "--meta-only" in sys.argv[3:])
    else:
        sys.exit(__doc__)
