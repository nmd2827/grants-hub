"""Two small web servers: the app on this computer, and the camera page for the phone.

The app only listens on this computer. The phone page is on the local network, over HTTPS because
browsers only allow camera use there, and needs the secret in its address.
"""
import datetime
import io
import ipaddress
import json
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import webbrowser
import zipfile
from pathlib import Path

import numpy as np
import trimesh
from flask import Blueprint, Flask, abort, jsonify, request, send_file, send_from_directory
from werkzeug.exceptions import HTTPException
from werkzeug.serving import make_server

from . import markers, store, surface
from .capture import Capture, save_photo
from .sfm import ScanError
from .turntable import TurntableError, ports

STATIC = Path(__file__).parent / "static"
APP_PORT, PHONE_PORT = 8765, 8766

capture = Capture()
jobs, jobs_lock = {}, threading.Lock()


def _common(app):
    app.config["MAX_CONTENT_LENGTH"] = 400 * 1024 * 1024

    @app.errorhandler(Exception)
    def oops(e):
        if isinstance(e, HTTPException):
            return jsonify(error=e.description), e.code
        if isinstance(e, KeyError):
            return jsonify(error="That scan no longer exists."), 404
        if isinstance(e, (ValueError, ScanError, TurntableError)):
            return jsonify(error=str(e)), 400
        app.logger.exception("request failed")
        return jsonify(error=f"Something went wrong ({type(e).__name__})."), 500

    @app.after_request
    def headers(r):
        r.headers["X-Content-Type-Options"] = "nosniff"
        if request.path.startswith(("/api", "/p/")):
            r.headers["Cache-Control"] = "no-store"
        return r


def _body():
    d = request.get_json(silent=True)
    return d if isinstance(d, dict) else {}


# ---- what the computer and the phone can both do ---------------------------------------------

def shared_routes():
    api = Blueprint("api", __name__)

    @api.get("/ports")
    def list_ports():
        return jsonify(ports())

    @api.post("/scans")
    def new_scan():
        d = _body()
        mode = d.get("mode")
        if mode not in ("turntable", "handheld"):
            raise ValueError("Choose turntable or handheld.")
        return jsonify(store.create(str(d.get("name") or "Scan").strip() or "Scan", mode))

    @api.post("/capture/start")
    def start():
        d = _body()
        scan = store.get(d.get("scan"))
        capture.start(scan["id"], d.get("kind"), d.get("total", 36), d.get("port"))
        return jsonify(capture.state())

    @api.post("/capture/stop")
    def stop():
        capture.stop()
        return jsonify(capture.state())

    @api.post("/scans/<sid>/build")
    def build(sid):
        scan, d, s = store.get(sid), _body(), store.settings()
        if capture.state()["scan"] == sid:
            capture.stop()
        if d.get("quality") not in ("draft", "normal", "fine"):
            raise ValueError("Choose a quality.")
        opts = {"mode": scan["mode"], "quality": d["quality"], "print_scale": s["check_bar_mm"] / markers.CHECK_BAR,
                "max_height": float(np.clip(float(d.get("max_height") or 200), 10, 400))}
        with jobs_lock:
            if any(j["state"] == "running" for j in jobs.values()):
                raise ValueError("Another model is being built. Wait for it to finish, or cancel it.")
            proc = subprocess.Popen([sys.executable, "-m", "scanner_app.worker", str(store.folder(sid)), json.dumps(opts)],
                                    stdout=subprocess.PIPE, text=True, encoding="utf-8", errors="replace",
                                    cwd=Path(__file__).parent.parent)
            jobs[sid] = {"state": "running", "step": "Starting", "progress": 0.0, "proc": proc}
        threading.Thread(target=_watch, args=(sid, proc), daemon=True).start()
        return jsonify(ok=True)

    @api.get("/scans/<sid>/build")
    def build_state(sid):
        return jsonify({k: v for k, v in jobs.get(sid, {"state": "none"}).items() if k != "proc"})

    @api.delete("/scans/<sid>/build")
    def build_cancel(sid):
        _cancel(sid)
        return jsonify(ok=True)

    @api.get("/scans/<sid>/model.stl")
    def model(sid):
        return send_from_directory(store.folder(sid), "model.stl")

    @api.post("/scans/<sid>/prepare")
    def prepare(sid):
        """Make the print-ready version. Everything downloaded comes from this."""
        folder, d = store.folder(sid), _body()
        if not (folder / "model.stl").exists():
            raise ValueError("Build the model first.")

        def num(k, default, lo, hi):
            v = float(d.get(k) if d.get(k) not in (None, "") else default)
            if not lo <= v <= hi:
                raise ValueError(f"{k.replace('_', ' ').capitalize()} must be between {lo:g} and {hi:g}.")
            return v
        rot = [float(x) for x in (d.get("rotate") or (0, 0, 0))][:3]
        height = num("height", 0, 0, 5000)
        mesh = surface.prepare(trimesh.load_mesh(folder / "model.stl"), rot, height or None,
                               num("scale", 1, .01, 100), num("cut_base", 0, 0, 1000), int(num("smooth", 0, 0, 5)),
                               int(num("max_faces", 0, 0, 5_000_000)) or None)
        mesh.export(folder / "print.stl")
        return jsonify(surface.facts(mesh, store.settings()["bed"]))

    @api.get("/scans/<sid>/print.<fmt>")
    def download(sid, fmt):
        folder = store.folder(sid)
        src = folder / "print.stl"
        if not src.exists():
            abort(404)
        if fmt == "stl":
            return send_file(src, "model/stl", as_attachment="view" not in request.args, download_name=f"{sid}.stl")
        mesh = trimesh.load_mesh(src)
        if fmt == "3mf":
            return send_file(io.BytesIO(mesh.export(file_type="3mf")), "model/3mf", as_attachment=True,
                             download_name=f"{sid}.3mf")
        if fmt == "zip":
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
                for name, part in surface.split_for_bed(mesh, np.array(store.settings()["bed"]) - 10):
                    z.writestr(f"{sid}-{name}.stl", part.export(file_type="stl"))
            buf.seek(0)
            return send_file(buf, "application/zip", as_attachment=True, download_name=f"{sid}-pieces.zip")
        abort(404)

    return api


# ---- the app ---------------------------------------------------------------------------------

def make_app(phone_url):
    app = Flask(__name__, static_folder=str(STATIC), static_url_path="/static")
    _common(app)
    app.register_blueprint(shared_routes(), url_prefix="/api")

    @app.before_request
    def local_only():
        # Other web pages must not be able to drive this app through the browser.
        host = request.host.rsplit(":", 1)[0]
        if host not in ("127.0.0.1", "localhost"):
            abort(403)
        origin = request.headers.get("Origin")
        if request.method != "GET" and origin and origin != f"http://{request.host}":
            abort(403)

    @app.get("/")
    def index():
        return send_from_directory(STATIC, "index.html")

    @app.get("/api/state")
    def state():
        return jsonify(scans=store.all_scans(), settings=store.settings(), capture=capture.state(),
                       phone_url=phone_url)

    @app.get("/api/qr.svg")
    def qr():
        import qrcode
        import qrcode.image.svg
        buf = io.BytesIO()
        qrcode.make(phone_url, image_factory=qrcode.image.svg.SvgPathImage, border=2).save(buf)
        return buf.getvalue(), 200, {"Content-Type": "image/svg+xml"}

    @app.post("/api/settings")
    def settings():
        d, out = _body(), {}
        if "paper" in d:
            if d["paper"] not in ("letter", "a4"):
                raise ValueError("Choose Letter or A4.")
            out["paper"] = d["paper"]
        if "check_bar_mm" in d:
            out["check_bar_mm"] = float(d["check_bar_mm"])
            if not 80 <= out["check_bar_mm"] <= 120:
                raise ValueError("The bar should measure close to 100 mm.")
        if "bed" in d:
            out["bed"] = [float(x) for x in d["bed"]]
            if len(out["bed"]) != 3 or not all(50 <= x <= 1000 for x in out["bed"]):
                raise ValueError("Enter three bed sizes between 50 and 1000 mm.")
        return jsonify(store.save_settings(out))

    @app.get("/print/<kind>.pdf")
    def sheet(kind):
        if kind not in ("disc", "card"):
            abort(404)
        make = markers.disc_pdf if kind == "disc" else markers.card_pdf
        return send_file(io.BytesIO(make(store.settings()["paper"])), "application/pdf",
                         download_name=f"scanner-{kind}.pdf")

    @app.delete("/api/scans/<sid>")
    def drop_scan(sid):
        p = store.folder(sid)
        if capture.state()["scan"] == sid:
            capture.stop()
        _cancel(sid)
        shutil.rmtree(p)
        return jsonify(ok=True)

    @app.post("/api/scans/<sid>/photos")
    def add_photos(sid):
        need = store.get(sid)["mode"] == "turntable"
        added, refused = 0, []
        for f in request.files.getlist("photos"):
            try:
                save_photo(sid, f.read(), need)
                added += 1
            except ValueError as e:
                refused.append({"name": f.filename, "why": str(e)})
        return jsonify(added=added, refused=refused)

    @app.get("/api/scans/<sid>/photos/<name>")
    def photo(sid, name):
        folder = store.folder(sid)
        if name not in {p.name for p in store.photos(sid)}:
            abort(404)
        if "full" in request.args:
            return send_from_directory(folder / "photos", name)
        thumb = folder / "work" / f"thumb_{name}"
        if not thumb.exists():
            from PIL import Image
            thumb.parent.mkdir(exist_ok=True)
            im = Image.open(folder / "photos" / name)
            im.draft("RGB", (320, 320))
            im.thumbnail((240, 240))
            im.save(thumb)
        return send_file(thumb, "image/jpeg")

    @app.delete("/api/scans/<sid>/photos/<name>")
    def drop_photo(sid, name):
        for p in store.photos(sid):
            if p.name == name:
                p.unlink()
                (p.parent.parent / "work" / f"thumb_{name}").unlink(missing_ok=True)
        return jsonify(store.get(sid))

    @app.post("/api/turntable/test")
    def test_table():
        if capture.state()["phase"] in ("shoot", "moving"):
            raise ValueError("A scan is running. Stop it first.")
        from .turntable import Turntable
        port = _body().get("port")
        with capture.lock:
            if capture.table is None or capture.table.port != port:
                capture.release()
                capture.table = Turntable(port)
            try:
                capture.table.move(30)
            except TurntableError:
                capture.release()
                raise
        return jsonify(ok=True)

    return app


def _watch(sid, proc):
    job, ended = jobs[sid], False
    for line in proc.stdout:
        if not line.startswith("@@"):
            continue
        d = json.loads(line[2:])
        if "error" in d:
            job.update(state="failed", error=d["error"])
            ended = True
        elif d.get("done"):
            try:
                store.update(sid, model=d["info"])
                (store.folder(sid) / "print.stl").unlink(missing_ok=True)
            except KeyError:
                pass
            job.update(state="done", progress=1.0)
            ended = True
        else:
            job.update(d)
    proc.wait()
    if not ended and job["state"] == "running":
        job.update(state="failed", error="The build stopped unexpectedly. Try Draft quality, which needs less memory.")


def _cancel(sid):
    job = jobs.get(sid)
    if job and job["state"] == "running":
        job["state"] = "cancelled"
        job["proc"].kill()
        job["proc"].wait()


# ---- the phone page --------------------------------------------------------------------------

def make_phone_app(token):
    app = Flask("phone", static_folder=str(STATIC), static_url_path="/static")
    _common(app)
    api = shared_routes()

    @app.url_value_preprocessor
    def check(endpoint, values):
        # Everything except the page's own scripts sits behind the secret in the address.
        if endpoint == "static":
            return
        if not values or not secrets.compare_digest(values.pop("token", "").encode(), token.encode()):
            abort(404)

    @api.get("/state")
    def state():
        scans = [{**d, "photos": len(d["photos"])} for d in store.all_scans()]
        return jsonify(scans=scans, capture=capture.state(), bed=store.settings()["bed"])

    @api.post("/photo")
    def photo():
        return jsonify(capture.photo(request.get_data(), int(request.args["run"]), int(request.args["shot"])))

    app.register_blueprint(api, url_prefix="/p/<token>/api")

    @app.get("/p/<token>/")
    def page():
        return send_from_directory(STATIC, "phone.html")

    return app


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("192.0.2.1", 9))  # picks a route; sends nothing
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def certificate(ip):
    """A self-made certificate, kept between runs so the phone only has to accept it once."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    store.ROOT.mkdir(parents=True, exist_ok=True)
    tag = ip.replace(".", "-")
    crt, key = store.ROOT / f"phone-{tag}.crt", store.ROOT / f"phone-{tag}.key"
    now = datetime.datetime.now(datetime.timezone.utc)
    if crt.exists() and key.exists():
        if x509.load_pem_x509_certificate(crt.read_bytes()).not_valid_after_utc > now + datetime.timedelta(days=7):
            return str(crt), str(key)
    k = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "Phone scanner")])
    c = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(k.public_key())
         .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
         .not_valid_after(now + datetime.timedelta(days=390))
         .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address(ip))]), False)
         .add_extension(x509.BasicConstraints(ca=False, path_length=None), True).sign(k, hashes.SHA256()))
    key.touch(mode=0o600)
    key.write_bytes(k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                    serialization.NoEncryption()))
    crt.write_bytes(c.public_bytes(serialization.Encoding.PEM))
    return str(crt), str(key)


def main():
    ip, token = lan_ip(), secrets.token_urlsafe(9)
    phone_url = f"https://{ip}:{PHONE_PORT}/p/{token}/"
    try:
        phone = make_server("0.0.0.0", PHONE_PORT, make_phone_app(token), threaded=True, ssl_context=certificate(ip))
        app = make_server("127.0.0.1", APP_PORT, make_app(phone_url), threaded=True)
    except (OSError, SystemExit):
        sys.exit("The scanner app seems to be running already. Look for it in your browser at "
                 f"http://localhost:{APP_PORT}")
    threading.Thread(target=phone.serve_forever, daemon=True).start()
    url = f"http://localhost:{APP_PORT}"
    print(f"\n  Phone Scanner is running at {url}\n  Scans are saved in {store.ROOT}\n  Close this window to quit.\n")
    if "--no-browser" not in sys.argv:
        webbrowser.open(url)
    try:
        app.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        for sid in list(jobs):
            _cancel(sid)
        capture.release()


if __name__ == "__main__":
    main()
