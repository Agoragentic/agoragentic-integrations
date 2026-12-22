"""Bounded, read-only coverage for portable npm text tarballs.

Only one gzip stream of plain, regular ustar files is supported. Parse records
in memory. Never extract, resolve links, run package tools, or use member paths
as filesystem paths. An unrecognized encoding makes the scan incomplete.
"""
import hashlib
import re
import zlib

from gitleaks_runtime import scan_string
from repo_exposure_checker import MAX_FILE, git_command, is_lfs_pointer, scan_text

BLOCK = 512
MAX_MEMBERS = 128
MAX_VERSIONS = 16
MAX_TOTAL = 32 * 1024 * 1024
GZIP_HEADER = bytes.fromhex("1f8b08000000000002ff")
END = bytes(2 * BLOCK)


def require(ok):
    if not ok:
        raise ValueError("Unsupported or incomplete package archive")


def members(blob):
    """Accept npm's portable header layout only, including its fixed timestamp."""
    require(len(blob) <= MAX_FILE and blob.startswith(GZIP_HEADER))
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
    raw = decoder.decompress(blob, MAX_FILE + 1)
    require(decoder.eof and not decoder.unused_data and not decoder.unconsumed_tail)
    require(len(raw) <= MAX_FILE and len(raw) % BLOCK == 0 and raw.endswith(END))
    pos = 0
    names = set()
    while pos < len(raw) - len(END):
        require(len(names) < MAX_MEMBERS)
        header = raw[pos:pos + BLOCK]
        pos += BLOCK
        name = header[:100].rstrip(b"\0").decode("ascii")
        require(re.fullmatch(r"package/(?:[a-zA-Z0-9_@.+-]+/)*[a-zA-Z0-9_@.+-]+", name))
        require(all(not part.endswith(".") for part in name.split("/")))
        key = name.lower()
        require(key not in names and not key.endswith((".tar", ".tgz", ".gz", ".zip")))
        require(not any(key.startswith(p + "/") or p.startswith(key + "/") for p in names))
        names.add(key)

        # Match all header bytes. No extension, owner, link or prefix fields.
        require(header[100:108] in (b"000644 \0", b"000755 \0"))
        require(not any(header[108:124]) and re.fullmatch(rb"[0-7]{10} \x00", header[124:136]))
        require(header[136:148] == b"3560116604 \0" and header[156:157] == b"0")
        require(not any(header[157:257]) and header[257:265] == b"ustar\x0000")
        require(not any(header[265:329]) and header[329:345] == b"000000 \x00" * 2)
        require(not any(header[345:]))
        checksum = sum(header[:148]) + 8 * 32 + sum(header[156:])
        require(header[148:156] == f"{checksum:06o} \0".encode())
        size = int(header[124:134], 8)
        end = pos + size
        padded = end + (-size % BLOCK)
        require(padded <= len(raw) - len(END) and not any(raw[end:padded]))
        data = raw[pos:end]
        require(b"\0" not in data and not is_lfs_pointer(data))
        yield name, data.decode("utf-8")
        pos = padded
    require(names and pos == len(raw) - len(END))


class ArchiveScan:
    """Scan each distinct version once, including transient versions in a PR."""

    def __init__(self, binary, repo):
        self.binary = binary
        self.repo = repo
        self.scans = {}
        self.total = 0
        self.counts = {"versions": 0, "members": 0, "bytes": 0}

    def inspect(self, path, oid, blob):
        require("\\" not in path and path.isprintable())
        key = (path, oid)
        if key in self.scans:
            return self.scans[key]
        require(len(self.scans) < MAX_VERSIONS)
        rows = []
        count = 0
        for name, text in members(blob):
            count += 1
            self.total += len(text.encode("utf-8"))
            require(self.total <= MAX_TOTAL)
            # A digest identifies the member without logging a sensitive name.
            identity = hashlib.sha256(name.encode("ascii")).hexdigest()
            location = f"/archive/{path}#{identity}"
            rows.extend(scan_text(name, location, self.repo))
            rows.extend(scan_text(text, location, self.repo))
            for content in (name, text):
                hits, status = scan_string(self.binary, content, self.repo, path=location)
                require(status["status"] == "completed" and (status["exitCode"] == 0) == (not hits))
                rows.extend(hits)
        require(count > 0)
        self.counts["versions"] += 1
        self.counts["members"] += count
        self.counts["bytes"] = self.total
        self.scans[key] = rows
        return rows

    @property
    def scanned_paths(self):
        """Archive paths inspected so far, including transient versions."""
        return {path for path, _ in self.scans}

    def history(self, root, base, head):
        # Gitleaks' Git mode scans text diffs. Include compressed snapshots
        # even if a later commit changed or removed them before the PR head.
        def git(*args):
            return git_command(root, *args).stdout

        log = git("log", "--format=", "--raw", "-z", "--no-abbrev", "--no-renames",
                  "--full-history", "-m", "--root", "--no-ext-diff", "--no-textconv",
                  base + ".." + head, "--", ":(icase,glob)**/*.tgz")
        if not log:
            return []
        fields = log.split(b"\0")
        require(fields.pop() == b"" and len(fields) % 2 == 0)
        rows = []
        for i in range(0, len(fields), 2):
            _, mode, _, oid, status = fields[i].split()
            if status == b"D":
                continue
            require(mode in (b"100644", b"100755") and re.fullmatch(rb"[a-f0-9]{40}", oid))
            path = fields[i + 1].decode("utf-8")
            if (path, oid) in self.scans:
                continue
            require(int(git("cat-file", "-s", oid.decode())) <= MAX_FILE)
            rows.extend(self.inspect(path, oid, git("cat-file", "blob", oid.decode())))
        return rows
