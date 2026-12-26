"""Scans on disk: one folder each, with photos/, model.stl and scan.json."""
import json
import os
import re
import threading
import time
from pathlib import Path

ROOT = Path(os.environ.get("SCANNER_HOME", Path.home() / "3D Scans"))
_lock = threading.RLock()


def slug_ok(s):
    return bool(re.fullmatch(r"[a-z0-9-]{1,64}", s or ""))


def folder(scan_id):
    if not slug_ok(scan_id):
        raise KeyError(scan_id)
    p = ROOT / scan_id
    if not (p / "scan.json").exists():
        raise KeyError(scan_id)
    return p


def create(name, mode):
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40] or "scan"
    with _lock:
        sid, n = base, 2
        while (ROOT / sid).exists():
            sid, n = f"{base}-{n}", n + 1
        (ROOT / sid / "photos").mkdir(parents=True)
        _write(ROOT / sid, {"id": sid, "name": name[:80], "mode": mode, "created": time.time()})
    return get(sid)


def _write(p, d):
    tmp = p / "scan.json.tmp"
    tmp.write_text(json.dumps(d, indent=1))
    os.replace(tmp, p / "scan.json")


def update(sid, **kw):
    with _lock:
        p = folder(sid)
        d = json.loads((p / "scan.json").read_text())
        d.update(kw)
        _write(p, d)


def photos(sid):
    return sorted((folder(sid) / "photos").glob("*.jpg"))


def get(sid):
    p = folder(sid)
    d = json.loads((p / "scan.json").read_text())
    d["photos"] = [f.name for f in photos(sid)]
    d["has_model"] = (p / "model.stl").exists()
    return d


def all_scans():
    out = []
    if ROOT.exists():
        for p in ROOT.iterdir():
            if slug_ok(p.name) and (p / "scan.json").exists():
                try:
                    out.append(get(p.name))
                except (ValueError, OSError):
                    continue
    return sorted(out, key=lambda d: -d.get("created", 0))


def next_photo(sid):
    """Reserve the next file name, so photos arriving together never collide."""
    with _lock:
        d = folder(sid) / "photos"
        nums = [int(f.stem) for f in d.glob("*.jpg") if f.stem.isdigit()]
        p = d / f"{max(nums, default=0) + 1:04d}.jpg"
        p.touch()
        return p


SETTINGS = {"paper": "letter", "check_bar_mm": 100.0, "bed": [220.0, 220.0, 220.0]}


def settings():
    try:
        return {**SETTINGS, **json.loads((ROOT / "settings.json").read_text())}
    except (OSError, ValueError):
        return dict(SETTINGS)


def save_settings(d):
    with _lock:
        ROOT.mkdir(parents=True, exist_ok=True)
        s = {**settings(), **d}
        (ROOT / "settings.json").write_text(json.dumps(s, indent=1))
        return s
