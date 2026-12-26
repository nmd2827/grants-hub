"""Quick checks (about a minute in all). tests/bench.py scans a whole simulated object."""
import io
import threading

import cv2
import numpy as np
import pytest
import trimesh
from PIL import Image

from scanner_app import markers, surface
from scanner_app.sfm import ScanError, umeyama


@pytest.fixture
def home(tmp_path, monkeypatch):
    from scanner_app import store
    monkeypatch.setattr(store, "ROOT", tmp_path)
    return tmp_path


def disc_jpeg():
    img = np.full((1400, 1400), 200, np.uint8)
    img[200:1200, 200:1200] = cv2.resize(markers.disc_image(6), (1000, 1000), interpolation=cv2.INTER_AREA)
    b = io.BytesIO()
    Image.fromarray(img).save(b, "JPEG", quality=95)
    return b.getvalue()


def test_disc_markers_are_where_the_layout_says():
    ppmm = 6
    d = markers.detect(markers.disc_image(ppmm))
    assert len(d) == markers.DISC_N
    for i, want in markers.disc_layout().items():
        px = np.c_[(want[:, 0] + 100) * ppmm, (100 - want[:, 1]) * ppmm]
        assert np.abs(d[i] - px).max() < 1.5


@pytest.mark.parametrize("paper,size", [("letter", (8.5, 11)), ("a4", (8.27, 11.69))])
def test_pdfs_are_true_size(paper, size):
    import re
    for make in (markers.disc_pdf, markers.card_pdf):
        box = re.search(rb"MediaBox \[ ?0 0 ([\d.]+) ([\d.]+)", make(paper, 150))
        assert [float(x) / 72 for x in box.groups()] == pytest.approx(size, abs=.02)


def test_umeyama_recovers_a_known_transform():
    rng = np.random.default_rng(0)
    A = rng.normal(size=(20, 3))
    R = cv2.Rodrigues(np.array([.3, -.5, 1.1]))[0]
    s, R2, t = umeyama(A, 2.5 * A @ R.T + [1, 2, 3])
    assert s == pytest.approx(2.5) and np.allclose(R, R2) and np.allclose(t, [1, 2, 3])


def test_prepare_sets_height_and_sits_on_the_bed():
    m = trimesh.creation.box((10, 20, 40))
    p = surface.prepare(m, rotate=(90, 0, 0), height=50)
    assert p.extents == pytest.approx([25, 100, 50], abs=.01)
    assert p.bounds[0][2] == pytest.approx(0) and p.is_watertight
    assert surface.prepare(m, cut_base=5).extents[2] == pytest.approx(35)
    with pytest.raises(ScanError):
        surface.prepare(m, cut_base=50)


def test_split_pieces_fit_and_keep_the_volume():
    m = trimesh.creation.box((500, 100, 230))
    parts = surface.split_for_bed(m, [210, 210, 210])
    assert len(parts) == 6
    assert sum(p.volume for _, p in parts) == pytest.approx(m.volume, rel=1e-4)
    assert all(p.is_watertight and (p.extents <= 210.01).all() for _, p in parts)


def test_damaged_surface_is_closed():
    m = trimesh.creation.icosphere(4, 20)
    m.update_faces(np.arange(len(m.faces)) % 97 != 0)
    solid = surface.as_mesh(surface.as_solid(m))
    assert solid.is_watertight and solid.volume == pytest.approx(4 / 3 * np.pi * 8000, rel=.06)


class FakeTable:
    port = "COM9"

    def __init__(self, port):
        self.moves, self.moved = [], threading.Event()

    def move(self, deg):
        self.moves.append(deg)
        self.moved.set()

    def close(self):
        pass


def test_motor_scan_turns_between_photos(home):
    import time
    from scanner_app import store
    from scanner_app.capture import Capture
    c, jpg = Capture(), disc_jpeg()
    sid = store.create("Knob", "turntable")["id"]
    c.start(sid, "motor", 12, "COM9", FakeTable)
    run = c.state()["run"]
    with pytest.raises(ValueError, match="out of turn"):
        c.photo(jpg, run, 5)
    blank = io.BytesIO()
    Image.new("L", (1000, 1000), 128).save(blank, "JPEG")
    with pytest.raises(ValueError, match="markers"):
        c.photo(blank.getvalue(), run, 1)
    for n in range(1, 13):
        end = time.time() + 5
        while c.state()["shot"] != n or c.state()["phase"] != "shoot":
            assert time.time() < end
            time.sleep(.01)
        c.photo(jpg, run, n)
    assert c.state()["phase"] == "done" and len(store.photos(sid)) == 12
    assert c.table.moves == [30.0] * 11


def test_serial_driver_against_a_simulated_board():
    from scanner_app.turntable import Turntable, TurntableError

    class Board:
        def __init__(self, *a, **k):
            self.out, self.sent = [b"TURNTABLE 1\r\n"], []

        def readline(self):
            return self.out.pop(0) if self.out else b""

        def write(self, b):
            self.sent.append(b)
            self.out.append(b"OK\r\n" if b.startswith(b"MOVE 1") else b"ERR range\r\n")

        def reset_input_buffer(self):
            self.out.clear()
    t = Turntable("X", Board)
    t.move(10)
    assert t._s.sent == [b"MOVE 10.000\n"]
    with pytest.raises(TurntableError, match="refused"):
        t.move(900)


def test_servers_guard_their_doors(home):
    from scanner_app import server
    app = server.make_app("https://x/").test_client()
    assert app.get("/api/state", headers={"Host": "evil.example"}).status_code == 403
    assert app.post("/api/scans", json={"mode": "handheld"}, headers={"Origin": "https://evil.example"}).status_code == 403
    made = app.post("/api/scans", json={"name": "../../x", "mode": "handheld"}).get_json()
    assert made["id"] == "x" and (home / "x").is_dir()
    assert app.get("/api/scans/nope/model.stl").status_code == 404
    phone = server.make_phone_app("secret").test_client()
    assert phone.get("/p/wrong/").status_code == 404
    assert phone.get("/p/wrong/api/state").status_code == 404
    assert phone.get("/api/state").status_code == 404
    assert phone.get("/p/secret/api/state").get_json()["scans"][0]["id"] == "x"
    assert phone.delete("/p/secret/api/scans/x").status_code in (404, 405)
