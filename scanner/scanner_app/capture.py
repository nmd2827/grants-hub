"""Steps through a scan: ask the phone for a photo, turn the platter, repeat."""
import io
import threading

import cv2
import numpy as np
from PIL import Image, ImageOps

from . import markers, store
from .turntable import Turntable, TurntableError

try:
    from pillow_heif import register_heif_opener
    register_heif_opener()
except ImportError:
    pass

MAX_SIDE = 4032


def save_photo(sid, data, need_markers=False):
    """Check and store one photo. Returns what was seen in it; raises ValueError with a plain reason."""
    try:
        img = ImageOps.exif_transpose(Image.open(io.BytesIO(data))).convert("RGB")
    except Exception as e:
        raise ValueError("That file is not a photo this app can read.") from e
    if max(img.size) > MAX_SIDE:
        img.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
    if min(img.size) < 480:
        raise ValueError("That photo is too small. Use the full-size original.")
    gray = np.asarray(img.convert("L"))
    seen = markers.detect(gray, set(range(markers.DISC_N))) if need_markers else {}
    if need_markers and len(seen) < 4:
        raise ValueError(f"Only {len(seen)} markers are readable. Get the whole disc in frame, in focus and without glare.")
    k = 1000 / max(gray.shape)
    sharp = cv2.Laplacian(cv2.resize(gray, None, fx=k, fy=k, interpolation=cv2.INTER_AREA), cv2.CV_64F).var()
    path = store.next_photo(sid)
    img.save(path, "JPEG", quality=94)
    return {"name": path.name, "markers": len(seen), "blurry": bool(sharp < 40)}


class Capture:
    def __init__(self):
        self.lock = threading.RLock()
        self.table = None
        self.reset()

    def reset(self):
        self.scan = None
        self.markers = False
        self.kind = None          # motor, hand or free
        self.phase = "idle"       # idle, shoot, moving, done, stopped
        self.shot = self.total = 0
        self.message = ""
        self.last = None
        self.run = getattr(self, "run", 0) + 1

    def state(self):
        with self.lock:
            return {k: getattr(self, k) for k in ("scan", "kind", "phase", "shot", "total", "message", "last", "run")}

    def start(self, scan, kind, total=36, port=None, open_table=Turntable):
        if kind not in ("motor", "hand", "free"):
            raise ValueError("Unknown way of scanning.")
        total = int(total)
        if not 12 <= total <= 120:
            raise ValueError("Choose between 12 and 120 photos.")
        mode = store.get(scan)["mode"]
        if mode == "handheld" and kind != "free":
            raise ValueError("Only things on the marker disc can be scanned with the turntable.")
        with self.lock:
            if self.phase in ("shoot", "moving"):
                raise ValueError("A scan is already running. Stop it first.")
            if kind == "motor" and (self.table is None or self.table.port != port):
                self.release()
                self.table = open_table(port)
            self.reset()
            self.scan, self.kind, self.markers = scan, kind, mode == "turntable"
            self.total = total if kind != "free" else 0
            self.shot, self.phase = 1, "shoot"

    def stop(self, message=""):
        with self.lock:
            if self.phase in ("shoot", "moving"):
                self.phase, self.message = "stopped", message

    def release(self):
        if self.table:
            self.table.close()
            self.table = None

    def photo(self, data, run, shot):
        with self.lock:
            if self.phase != "shoot" or run != self.run or shot != self.shot:
                raise ValueError("That photo arrived out of turn, so it was skipped.")
            seen = save_photo(self.scan, data, need_markers=self.markers)
            self.last = seen
            self.message = "The last photo looks blurry." if seen["blurry"] else ""
            if self.total and self.shot >= self.total:
                self.phase = "done"
            elif self.kind == "motor":
                self.phase = "moving"
                threading.Thread(target=self._advance, args=(self.run, 360 / self.total), daemon=True).start()
            else:
                self.shot += 1
            return self.state()

    def _advance(self, run, deg):
        try:
            self.table.move(deg)
        except TurntableError as e:
            with self.lock:
                self.release()
                if run == self.run:
                    self.stop(str(e))
            return
        with self.lock:
            if run == self.run and self.phase == "moving":
                self.shot += 1
                self.phase = "shoot"
