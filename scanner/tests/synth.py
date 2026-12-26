"""Renders photos of a known object, so the whole scanner can be checked against true sizes."""
import os
from concurrent.futures import ProcessPoolExecutor

import cv2
import numpy as np
import trimesh
from scipy.ndimage import map_coordinates

from scanner_app import markers

W, H, F = 1200, 900, 1150.0


def test_object():
    """An off-centre block with a post and a ball: 64 x 40 mm base, 72 mm tall overall."""
    import manifold3d as mf
    s = (mf.Manifold.cube((64, 40, 34)).translate((-30, -22, 0))
         + mf.Manifold.cylinder(40, 9, 9, 64).translate((-16, -4, 32))
         + mf.Manifold.sphere(14, 64).translate((18, 0, 38)))
    m = s.to_mesh()
    return trimesh.Trimesh(m.vert_properties[:, :3], m.tri_verts)


def noise(X, contrast=1.0):
    rng = np.random.default_rng(3)
    out = np.zeros(len(X))
    for cell, amp in ((1.6, .35), (4.0, .35), (12.0, .3)):
        g = rng.random((40, 40, 40))
        out += amp * map_coordinates(g, (X / cell).T, order=1, mode="grid-wrap")
    return 128 + (out - .5) * 380 * contrast


def render(mesh, R, t, rng, contrast=1.0, room_R=None, ground=None, ss=2):
    """World-to-camera R, t. room_R turns the background; ground(xy) paints the floor plane."""
    w, h, f = W * ss, H * ss, F * ss
    xs, ys = np.meshgrid(np.arange(w), np.arange(h))
    d = np.stack([(xs - (w - 1) / 2) / f, (ys - (h - 1) / 2) / f, np.ones((h, w))], -1).reshape(-1, 3) @ R
    o = -R.T @ t
    rd = d if room_R is None else d @ room_R.T
    u = rd / np.linalg.norm(rd, axis=1, keepdims=True)
    img = 0.8 * noise(u * 60 + 100) + 10
    s = np.where(d[:, 2] < -1e-6, -o[2] / np.minimum(d[:, 2], -1e-6), np.inf)
    G = o + d * np.where(np.isfinite(s), s, 0)[:, None]
    g = ground(G[:, :2])
    floor = np.isfinite(s) & (g >= 0)
    img[floor] = g[floor]
    small = np.nonzero(np.linalg.norm(np.cross(d, mesh.bounds.mean(0) - o), axis=1)
                       / np.linalg.norm(d, axis=1) < np.linalg.norm(mesh.extents) / 2)[0]
    loc, ray, tri = mesh.ray.intersects_location(np.broadcast_to(o, (len(small), 3)), d[small], multiple_hits=False)
    shade = 0.75 + 0.25 * np.abs(mesh.face_normals[tri] @ np.array([.4, .3, .86]))
    img[small[ray]] = noise(loc + 500, contrast) * shade
    img = img.reshape(h, w).astype(np.float32)
    img = cv2.resize(img, (W, H), interpolation=cv2.INTER_AREA)
    img = cv2.GaussianBlur(img, (0, 0), .5) + rng.normal(0, 1.5, img.shape)
    return np.clip(img, 0, 255).astype(np.uint8)


def look_at(eye, target):
    z = target - eye
    z = z / np.linalg.norm(z)
    x = np.cross(z, [0, 0, 1.0])
    x /= np.linalg.norm(x)
    R = np.array([x, np.cross(z, x), z])
    return R, -R @ eye


def _disc_ground():
    img = markers.disc_image(8).astype(np.float32)

    def f(xy):
        p = (xy + 100) * 8 - .5
        out = map_coordinates(img, [1600 - 1 - p[:, 1], p[:, 0]], order=1, cval=-1)
        return np.where(np.hypot(*xy.T) < 99.5, out, -1)
    return f


def _save_all(jobs):
    with ProcessPoolExecutor(max(1, (os.cpu_count() or 2) - 1)) as ex:
        list(ex.map(_save, jobs))


def _save(job):
    path, mesh, eye, target, seed, contrast, room, ground, card_at = job
    paint = _disc_ground() if ground == "disc" else _floor_ground(card_at)
    R, t = look_at(eye, target)
    cv2.imwrite(path, render(mesh, R, t, np.random.default_rng(seed), contrast, room, paint))


def turntable_photos(folder, mesh, steps=36, heights=(28, 50), dist=330, contrast=1.0):
    jobs = []
    for el in np.radians(heights):
        for k in range(steps):
            a = 2 * np.pi * k / steps
            eye = np.array([np.cos(a) * np.cos(el), np.sin(a) * np.cos(el), np.sin(el)]) * dist
            c, s = np.cos(-a), np.sin(-a)  # the room stays with the camera while the disc turns
            room = np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])
            jobs.append((f"{folder}/{len(jobs):04d}.png", mesh, eye, np.array([0, 0, 22.0]), len(jobs), contrast,
                         room, "disc", None))
    _save_all(jobs)


def _floor_ground(card_at):
    pp = 5
    card = np.full((230 * pp, 180 * pp), 255, np.uint8)
    markers._paste(card, lambda p: ((90 + p[0]) * pp, (115 - p[1]) * pp), pp, markers.card_layout())

    def ground(xy):
        out = noise(np.c_[xy, np.zeros(len(xy))] + 900)
        q = xy - card_at
        m = (np.abs(q[:, 0]) < 89) & (np.abs(q[:, 1]) < 114)
        out[m] = card[((115 - q[m, 1]) * pp).astype(int), ((90 + q[m, 0]) * pp).astype(int)]
        return np.maximum(out, 0)
    return ground


def handheld_photos(folder, mesh, count=40, dist=420, card_at=(0, 170)):
    rng, jobs = np.random.default_rng(1), []
    for k in range(count):
        a = 2 * np.pi * k / (count / 2) + rng.normal(0, .03)
        el = np.radians((28 if k < count / 2 else 48) + rng.normal(0, 2))
        eye = np.array([np.cos(a) * np.cos(el), np.sin(a) * np.cos(el), np.sin(el)]) * dist * rng.uniform(.95, 1.05)
        jobs.append((f"{folder}/{k:04d}.png", mesh, eye, np.array([0, 0, 25.0]) + rng.normal(0, 4, 3), k, 1.0, None,
                     "floor", card_at))
    _save_all(jobs)
