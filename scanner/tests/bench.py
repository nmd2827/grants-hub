"""python -m tests.bench turntable|handheld [draft|normal] : full scan of a known object."""
import os, sys, time, tempfile
import numpy as np, trimesh
from scanner_app.reconstruct import reconstruct
from tests import synth


def compare(mesh, truth):
    P = trimesh.sample.sample_surface(mesh, 20000, seed=1)[0]
    Q = trimesh.sample.sample_surface(truth, 20000, seed=1)[0]
    a = np.abs(trimesh.proximity.closest_point(truth, P)[1])
    b = np.abs(trimesh.proximity.closest_point(mesh, Q)[1])
    return {"accuracy_med": np.median(a), "accuracy_95": np.percentile(a, 95),
            "complete_med": np.median(b), "complete_95": np.percentile(b, 95)}


if __name__ == "__main__":
    mode, q = sys.argv[1], (sys.argv + ["normal"])[2]
    kw = {"contrast": float(sys.argv[3])} if len(sys.argv) > 3 else {}
    d = os.path.join(tempfile.gettempdir(), f"synth_{mode}{sys.argv[3] if kw else ''}")
    obj = synth.test_object()
    if not os.path.isdir(d):
        os.makedirs(d); t = time.time()
        getattr(synth, mode + "_photos")(d, obj, **kw); print("render", time.time() - t)
    t = time.time()
    m, info = reconstruct([os.path.join(d, f) for f in os.listdir(d) if f.endswith("png")], d, mode, q, 120,
                          log=lambda *a: None)
    print("reconstruct", round(time.time() - t), "s", info)
    if mode == "handheld":  # its origin is the scale card, 170 mm away from the object's
        m.apply_translation([0, 170, 0])
    print("true size", obj.extents, {k: round(float(v), 2) for k, v in compare(m, obj).items()})
    m.export(os.path.join(d, "out.stl"))
