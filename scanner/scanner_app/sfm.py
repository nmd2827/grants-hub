"""Work out where every photo was taken from."""
import os
import shutil

import cv2
import numpy as np

from . import markers


class ScanError(Exception):
    """A problem the person scanning can fix. The text is shown to them."""


class View:
    """One undistorted greyscale photo with its camera: x = K (R X + t)."""

    def __init__(self, gray, K, R, t, name):
        self.gray, self.K, self.R, self.t, self.name = gray, K, R, np.asarray(t, float).reshape(3), name

    @property
    def center(self):
        return -self.R.T @ self.t

    def project(self, X):
        c = np.asarray(X) @ self.R.T + self.t
        p = c @ self.K.T
        with np.errstate(divide="ignore", invalid="ignore"):
            return p[..., :2] / p[..., 2:], c[..., 2]

    def resized(self, max_side):
        return make_view(self.gray, self.K, None, self.R, self.t, self.name, max_side)


def load_gray(path, max_side=None):
    img = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
    if img is None:
        raise ScanError(f"Could not read the photo {os.path.basename(path)}.")
    return shrink(img, max_side)[0]


def shrink(img, max_side):
    s = 1.0
    if max_side and max(img.shape[:2]) > max_side:
        s = max_side / max(img.shape[:2])
        size = (round(img.shape[1] * s), round(img.shape[0] * s))
        img = cv2.resize(img, size, interpolation=cv2.INTER_AREA)
    return img, s


def make_view(gray, K, dist, R, t, name, max_side):
    """Undistort, then shrink to the working size."""
    if dist is not None and np.any(dist):
        gray = cv2.undistort(gray, K, dist)
    small, _ = shrink(gray, max_side)
    sx, sy = small.shape[1] / gray.shape[1], small.shape[0] / gray.shape[0]
    K2 = np.diag([sx, sy, 1.0]) @ K
    K2[0, 2] += (sx - 1) / 2
    K2[1, 2] += (sy - 1) / 2
    return View(small, K2, R, t, name)


def turntable_views(paths, scale=1.0, max_side=1400, log=print):
    """Positions from the marker disc alone, so plain objects work as well as busy ones."""
    obj = markers.corners3d(markers.disc_layout(), scale)
    groups, skipped = {}, []
    for i, p in enumerate(paths):
        g = load_gray(p)
        d = markers.detect(g, obj)
        if len(d) < 4:
            skipped.append(os.path.basename(p))
            continue
        groups.setdefault(g.shape, []).append((p, d))
        log(f"Finding markers {i + 1}/{len(paths)}", (i + 1) / len(paths))
    n = sum(map(len, groups.values()))
    if n < 12:
        raise ScanError(f"The marker disc was only readable in {n} of {len(paths)} photos; at least 12 are needed. "
                        "Check that the disc is glued on, evenly lit, in focus and fully in frame.")
    views, errs = [], []
    for (h, w), items in groups.items():
        if len(items) < 8:
            skipped += [os.path.basename(p) for p, _ in items]
            continue
        K, dist, poses, err = _calibrate(items, obj, w, h)
        errs.append(err)
        for (p, _), pose in zip(items, poses):
            if pose is None:
                skipped.append(os.path.basename(p))
                continue
            views.append(make_view(load_gray(p), K, dist, *pose, os.path.basename(p), max_side))
    if len(views) < 12:
        raise ScanError("Too few photos could be positioned. Keep the phone on the same lens and zoom for the whole scan.")
    return views, {"photos_used": len(views), "photos_skipped": skipped, "marker_error_px": round(float(max(errs)), 2)}


def _calibrate(items, obj, w, h):
    def stack(its):
        o = [np.concatenate([obj[i] for i in d]).astype(np.float32) for _, d in its]
        q = [np.concatenate([d[i] for i in d]).astype(np.float32).reshape(-1, 1, 2) for _, d in its]
        return o, q
    f = 0.8 * max(w, h)
    K0 = np.array([[f, 0, (w - 1) / 2], [0, f, (h - 1) / 2], [0, 0, 1]])
    flags = (cv2.CALIB_USE_INTRINSIC_GUESS | cv2.CALIB_FIX_ASPECT_RATIO | cv2.CALIB_FIX_PRINCIPAL_POINT
             | cv2.CALIB_ZERO_TANGENT_DIST | cv2.CALIB_FIX_K2 | cv2.CALIB_FIX_K3)
    good = list(range(len(items)))
    for _ in range(2):  # the second pass runs without photos that fit badly (blur, bumps)
        o, q = stack([items[i] for i in good])
        rms, K, dist, rv, tv = cv2.calibrateCamera(o, q, (w, h), K0.copy(), np.zeros(5), flags=flags)[:5]
        if not 0.4 * max(w, h) < K[0, 0] < 5 * max(w, h):
            raise ScanError("Could not work out the phone's lens from the markers. "
                            "Tilt the phone to look down at about 30 degrees and scan again.")
        e = np.array([np.sqrt(np.mean((cv2.projectPoints(a, r, t, K, dist)[0] - b) ** 2) * 2)
                      for a, b, r, t in zip(o, q, rv, tv)])
        limit = max(3 * np.median(e), 1.0)
        kept = [i for i, x in zip(good, e) if x <= limit]
        poses = [None] * len(items)
        for i, x, r, t in zip(good, e, rv, tv):
            if x <= limit:
                poses[i] = (cv2.Rodrigues(r)[0], t.ravel())
        if len(kept) == len(good) or len(kept) < 8:
            break
        good = kept
    return K, dist.ravel(), poses, float(np.median(e))


def handheld_views(paths, work, scale=1.0, max_side=1400, log=print):
    """Positions from features in the scene (COLMAP). A scale card in shot sets size and floor."""
    import pycolmap
    img_dir, db = os.path.join(work, "sfm_images"), os.path.join(work, "sfm.db")
    shutil.rmtree(img_dir, ignore_errors=True)
    os.makedirs(img_dir)
    if os.path.exists(db):
        os.remove(db)
    shapes = set()
    for p in paths:
        g = shrink(cv2.imread(str(p)), 2000)[0]
        shapes.add(g.shape)
        cv2.imwrite(os.path.join(img_dir, os.path.splitext(os.path.basename(p))[0] + ".jpg"), g,
                    [cv2.IMWRITE_JPEG_QUALITY, 95])
    mode = pycolmap.CameraMode.SINGLE if len(shapes) == 1 else pycolmap.CameraMode.PER_IMAGE
    log("Finding features in the photos", 0.1)
    opts = pycolmap.FeatureExtractionOptions()
    opts.sift.max_num_features = 5000  # plenty for overlapping photos, and matching time grows with its square
    pycolmap.extract_features(db, img_dir, camera_mode=mode, extraction_options=opts,
                              reader_options=pycolmap.ImageReaderOptions(camera_model="SIMPLE_RADIAL"))
    log("Matching photos to each other", 0.35)
    pycolmap.match_exhaustive(db)
    log("Working out camera positions", 0.65)
    out = os.path.join(work, "sfm_model")
    shutil.rmtree(out, ignore_errors=True)
    os.makedirs(out)
    recs = pycolmap.incremental_mapping(db, img_dir, out)
    if not recs:
        raise ScanError("The photos could not be matched to each other. Take more, with at least two-thirds overlap "
                        "between neighbours, and avoid blank or shiny subjects.")
    rec = max(recs.values(), key=lambda r: r.num_reg_images())
    if rec.num_reg_images() < 10:
        raise ScanError(f"Only {rec.num_reg_images()} photos could be matched to each other; at least 10 are needed. "
                        "Move in smaller steps around the subject.")
    raw = []
    for im in rec.images.values():
        if not im.has_pose:
            continue
        T = im.cam_from_world() if callable(im.cam_from_world) else im.cam_from_world
        cam = rec.cameras[im.camera_id]
        f, cx, cy, k = cam.params
        # COLMAP puts pixel centres at .5; OpenCV puts them at whole numbers.
        K = np.array([[f, 0, cx - .5], [0, f, cy - .5], [0, 0, 1]])
        raw.append((im.name, K, np.array([k, 0, 0, 0, 0.]), T.rotation.matrix(), np.array(T.translation)))
    raw.sort(key=lambda r: r[0])
    pts = np.array([p.xyz for p in rec.points3D.values() if p.track.length() >= 3 and p.error < 2])
    S = _card_transform(raw, img_dir, scale)
    info = {"photos_used": len(raw), "photos_skipped": len(paths) - len(raw), "scale_known": S is not None}
    s, Rw, tw = S if S is not None else _upright(raw)
    views = []
    for name, K, dist, R, t in raw:  # X_new = s Rw X + tw
        R2 = R @ Rw.T
        views.append(make_view(load_gray(os.path.join(img_dir, name)), K, dist, R2, s * t - R2 @ tw, name, max_side))
    return views, pts @ Rw.T * s + tw, info


def _card_transform(raw, img_dir, scale):
    """Similarity transform putting the scale card at the origin, or None if it is not in shot."""
    layout = markers.corners3d(markers.card_layout(), scale)
    rays = {}
    for name, K, dist, R, t in raw:
        for i, c in markers.detect(load_gray(os.path.join(img_dir, name)), layout).items():
            und = cv2.undistortPoints(c.reshape(-1, 1, 2), K, dist).reshape(-1, 2)
            for k in range(4):
                rays.setdefault((i, k), []).append((und[k], np.c_[R, t]))
    A, B = [], []
    for (i, k), obs in rays.items():
        if len(obs) < 3:
            continue
        M = np.concatenate([[u[0] * P[2] - P[0], u[1] * P[2] - P[1]] for u, P in obs])
        X = np.linalg.svd(M)[2][-1]
        A.append(X[:3] / X[3])
        B.append(layout[i][k])
    if len(A) < 8:
        return None
    A, B = np.array(A), np.array(B)
    s, R, t = umeyama(A, B)
    if np.median(np.linalg.norm(A @ R.T * s + t - B, axis=1)) > 3:
        return None
    return s, R, t


def umeyama(A, B):
    """Least-squares B = s R A + t."""
    a, b = A.mean(0), B.mean(0)
    U, D, Vt = np.linalg.svd((B - b).T @ (A - a) / len(A))
    E = np.diag([1, 1, np.sign(np.linalg.det(U @ Vt))])
    R = U @ E @ Vt
    s = np.trace(np.diag(D) @ E) / ((A - a) ** 2).sum(1).mean()
    return s, R, b - s * R @ a


def _upright(raw):
    """With no card, take up from how the phone was held and use a nominal size."""
    up = np.mean([-R[1] for _, _, _, R, _ in raw], 0)
    up /= np.linalg.norm(up)
    x = np.cross([0, 1, 0] if abs(up[1]) < .9 else [1, 0, 0], up)
    x /= np.linalg.norm(x)
    Rw = np.array([x, np.cross(up, x), up])
    C = np.array([-R.T @ t for _, _, _, R, t in raw])
    s = 300.0 / np.median(np.linalg.norm(C - C.mean(0), axis=1))
    return s, Rw, -s * Rw @ C.mean(0)
