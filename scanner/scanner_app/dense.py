"""Turn positioned photos into a dense set of surface points.

Each photo is compared with its neighbours over many candidate planes; the plane where the
patches agree best gives the depth. Only depths that several photos agree on are kept.
"""
import os
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np
from scipy import ndimage
from scipy.spatial import cKDTree

WIN = 9


class Region:
    """The space the object occupies: a vertical cylinder, in mm."""

    def __init__(self, center, radius, z0, z1):
        self.c, self.r, self.z0, self.z1 = np.asarray(center, float), float(radius), float(z0), float(z1)

    def hull(self):
        a = np.linspace(0, 2 * np.pi, 24, endpoint=False)
        ring = np.c_[self.c[0] + self.r * np.cos(a), self.c[1] + self.r * np.sin(a)]
        return np.concatenate([np.c_[ring, np.full(24, z)] for z in (self.z0, self.z1)])

    def contains(self, X):
        return ((np.hypot(X[..., 0] - self.c[0], X[..., 1] - self.c[1]) <= self.r)
                & (X[..., 2] >= self.z0) & (X[..., 2] <= self.z1))


def neighbours(views, target, count=4, lo=4.0, hi=28.0):
    """For each view, nearby views split into those to its left and to its right."""
    C = np.array([v.center for v in views])
    D = C - target
    D /= np.linalg.norm(D, axis=1, keepdims=True)
    out = []
    for i, v in enumerate(views):
        ang = np.degrees(np.arccos(np.clip(D @ D[i], -1, 1)))
        side = (C - C[i]) @ v.R[0]
        ok = [j for j in np.argsort(np.abs(ang - 11)) if lo <= ang[j] <= hi and j != i]
        half = count // 2
        out.append(([j for j in ok if side[j] < 0][:half], [j for j in ok if side[j] >= 0][:half]))
    return out


def _roi(v, region):
    p, z = v.project(region.hull())
    h, w = v.gray.shape
    if np.any(z <= 0):
        return 0, 0, w, h
    x0, y0 = np.floor(np.clip(p.min(0) - WIN, 0, [w, h])).astype(int)
    x1, y1 = np.ceil(np.clip(p.max(0) + WIN, 0, [w, h])).astype(int)
    return x0, y0, x1, y1


def depth_map(views, i, sides, region, flat_planes=True):
    """Depth and confidence for one view, over its region of interest."""
    v = views[i]
    x0, y0, x1, y1 = _roi(v, region)
    nbrs = [j for s in sides for j in s]
    if x1 - x0 < 20 or y1 - y0 < 20 or not nbrs:
        return None
    size = (int(x1 - x0), int(y1 - y0))
    K = v.K.copy()
    K[0, 2] -= x0
    K[1, 2] -= y0
    Ki = np.linalg.inv(K)
    ref = v.gray[y0:y1, x0:x1].astype(np.float32)

    def box(a):
        return cv2.boxFilter(a, -1, (WIN, WIN), borderType=cv2.BORDER_REFLECT)
    mr = box(ref)
    vr = box(ref * ref) - mr * mr
    textured = vr > 3.0

    rel = []
    for j in nbrs:
        n = views[j]
        Rrs = n.R @ v.R.T
        rel.append((n, Rrs, n.t - Rrs @ v.t))
    _, z = v.project(region.hull())
    znear, zfar = max(z.min(), 1.0), max(z.max(), 2.0)
    base = np.median([np.linalg.norm(views[j].center - v.center) for j in nbrs])
    step = 0.6 / (K[0, 0] * base)  # inverse-depth step that moves a match 0.6 px
    n_front = int(np.clip((1 / znear - 1 / zfar) / step, 32, 400))
    inv = np.linspace(1 / zfar, 1 / znear, n_front)
    families = [(np.array([0, 0, 1.0]), 1 / inv)]
    if flat_planes:  # horizontal planes resolve tops and ledges seen at a slant
        nr = v.R[:, 2]
        dz = 0.6 * np.median(z) ** 2 / (K[0, 0] * base)
        hs = np.linspace(region.z0, region.z1, int(np.clip((region.z1 - region.z0) / dz, 24, 300)))
        families.append((nr, hs + nr @ v.t))

    best = np.zeros(ref.shape, np.float32)
    depth = np.zeros(ref.shape, np.float32)
    ys, xs = np.mgrid[:size[1], :size[0]].astype(np.float32)
    ray = np.stack([xs * Ki[0, 0] + Ki[0, 2], ys * Ki[1, 1] + Ki[1, 2], np.ones_like(xs)], -1).astype(np.float32)
    nl = len(sides[0])
    for normal, ds in families:
        prev = cur = None
        fbest, fidx = np.zeros_like(ref), np.zeros_like(ref)
        for k, d in enumerate(list(ds) + [None]):
            if d is None or abs(d) < 1e-6:
                nxt = np.zeros_like(ref)
            else:
                scores = []
                for n, Rrs, trs in rel:
                    H = n.K @ (Rrs + np.outer(trs, normal) / d) @ Ki
                    w = cv2.warpPerspective(n.gray, H, size, flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP
                                            ).astype(np.float32)
                    mw = box(w)
                    vw = box(w * w) - mw * mw
                    s = (box(ref * w) - mr * mw) / np.sqrt(np.maximum(vr, 1) * np.maximum(vw, 1))
                    scores.append(s)
                L, R = scores[:nl], scores[nl:]
                nxt = np.maximum(*[sum(q) / len(q) if q else np.full_like(ref, -1) for q in (L, R)])
            if cur is not None:
                p = prev if prev is not None else np.zeros_like(cur)
                m = cur > fbest
                den = p - 2 * cur + nxt
                off = np.where(den < -1e-6, 0.5 * (p - nxt) / np.minimum(den, -1e-6), 0)
                fidx = np.where(m, k - 1 + np.clip(off, -.5, .5), fidx)
                fbest = np.where(m, cur, fbest)
            prev, cur = cur, nxt
        # interpolate in the space where planes are evenly spaced
        idx = np.arange(len(ds))
        if normal[2] == 1.0 and normal[0] == 0:
            dval = 1 / np.interp(fidx, idx, 1 / ds)
        else:
            dval = np.interp(fidx, idx, ds)
        den = ray @ normal.astype(np.float32)
        z_here = np.where(np.abs(den) > 1e-3, dval / np.where(np.abs(den) > 1e-3, den, 1), 0)
        m = fbest > best
        best = np.where(m, fbest, best)
        depth = np.where(m, z_here, depth)
    # On a turntable the room stands still while the object turns. A patch that matches just as
    # well without moving is background; left in, it would pile up as a ghost on the spin axis.
    still = np.full(ref.shape, -1, np.float32)
    for j in nbrs:
        if views[j].gray.shape == v.gray.shape:
            w = views[j].gray[y0:y1, x0:x1].astype(np.float32)
            mw = box(w)
            vw = box(w * w) - mw * mw
            still = np.maximum(still, (box(ref * w) - mr * mw) / np.sqrt(np.maximum(vr, 1) * np.maximum(vw, 1)))
    still = cv2.dilate(((still > 0.5) & (still > best - 0.1)).astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    bad = (best < 0.6) | ~textured | still | (depth <= 0)
    depth[bad] = 0
    X = (ray * depth[..., None] - v.t) @ v.R
    depth[~region.contains(X)] = 0
    full = np.zeros(v.gray.shape, np.float32)
    full[y0:y1, x0:x1] = depth
    return full


def _backproject(v, depth, ys, xs):
    z = depth[ys, xs]
    c = np.c_[(xs - v.K[0, 2]) / v.K[0, 0] * z, (ys - v.K[1, 2]) / v.K[1, 1] * z, z]
    return (c - v.t) @ v.R


def consistent_points(views, depths, i, others, min_agree=2):
    """Points of view i confirmed by other views, averaged with what those views saw."""
    v, d = views[i], depths[i]
    if d is None:
        return np.zeros((0, 6))
    ys, xs = np.nonzero(d)
    X = _backproject(v, d, ys, xs)
    tol = 0.005 * d[ys, xs]
    total, n = X.copy(), np.ones(len(X))
    for j in others:
        if depths[j] is None:
            continue
        p, z = views[j].project(X)
        h, w = depths[j].shape
        px, py = np.rint(np.nan_to_num(p, nan=-9, posinf=-9, neginf=-9)).astype(int).T
        ok = (px >= 0) & (py >= 0) & (px < w) & (py < h) & (z > 0)
        idx = np.nonzero(ok)[0]
        dj = depths[j][py[idx], px[idx]]
        hit = (dj > 0) & (np.abs(dj - z[idx]) < tol[idx])
        idx = idx[hit]
        total[idx] += _backproject(views[j], depths[j], py[idx], px[idx])
        n[idx] += 1
    keep = n > min_agree
    P = total[keep] / n[keep, None]
    to_cam = v.center - P
    return np.c_[P, to_cam / np.linalg.norm(to_cam, axis=1, keepdims=True)]


def dense_cloud(views, region, flat_planes=True, log=print):
    target = np.r_[region.c[:2], (region.z0 + region.z1) / 2]
    nb = neighbours(views, target)
    depths = [None] * len(views)
    done = [0]
    cv2.setNumThreads(1)

    def run(i):
        depths[i] = depth_map(views, i, nb[i], region, flat_planes)
        done[0] += 1
        log(f"Measuring depth {done[0]}/{len(views)}", done[0] / len(views))
    try:
        with ThreadPoolExecutor(max(1, min(8, os.cpu_count() or 2))) as ex:
            list(ex.map(run, range(len(views))))
    finally:
        cv2.setNumThreads(-1)
    near = neighbours(views, target, count=8, lo=3.0, hi=35.0)
    pts = [consistent_points(views, depths, i, near[i][0] + near[i][1]) for i in range(len(views))]
    return np.concatenate(pts)


def thin(P, voxel):
    """Average the points in each voxel. Returns points, directions and how many went in."""
    key = np.floor(P[:, :3] / voxel).astype(np.int64)
    _, inv, cnt = np.unique(key, axis=0, return_inverse=True, return_counts=True)
    inv = inv.ravel()
    out = np.stack([np.bincount(inv, P[:, k]) for k in range(6)], 1) / cnt[:, None]
    return out[:, :3], out[:, 3:], cnt


def clean_cloud(P, voxel, min_part=0.03):
    """Thin the cloud, drop strays and add normals. Returns Nx6."""
    X, view, cnt = thin(P, voxel)
    m = cnt >= 2
    X, view = X[m], view[m]
    if len(X) < 200:
        return np.zeros((0, 6))
    dist = cKDTree(X).query(X, 9)[0][:, 1:].mean(1)
    m = dist < np.median(dist) + 3 * dist.std()
    X, view = X[m], view[m]
    # connected clusters, at a coarse size so that small gaps do not split the object
    g = np.floor((X - X.min(0)) / (voxel * 5)).astype(int)
    grid = np.zeros(g.max(0) + 1, bool)
    grid[tuple(g.T)] = True
    lab = ndimage.label(grid, np.ones((3, 3, 3)))[0][tuple(g.T)]
    size = np.bincount(lab)
    m = size[lab] >= min_part * size.max()
    X, view = X[m], view[m]
    nn = cKDTree(X).query(X, min(24, len(X)))[1]
    Q = X[nn] - X[nn].mean(1, keepdims=True)
    N = np.linalg.eigh(np.einsum("nki,nkj->nij", Q, Q))[1][:, :, 0]
    N[(N * view).sum(1) < 0] *= -1
    return np.c_[X, N]
