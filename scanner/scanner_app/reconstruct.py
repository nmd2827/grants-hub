"""Photos in, solid model out."""
import numpy as np

from . import dense, sfm, surface

QUALITY = {"draft": (900, 8, 36), "normal": (1400, 9, 72), "fine": (2000, 10, 200)}


def _progress(log, a, b):
    return lambda msg, frac=0.0: log(msg, a + (b - a) * frac)


def _spread(items, n):
    if len(items) <= n:
        return items
    return [items[i] for i in np.unique(np.linspace(0, len(items) - 1, n).astype(int))]


def reconstruct(paths, work, mode="turntable", quality="normal", max_height=200.0, print_scale=1.0, log=print):
    """Returns (mesh in mm, info). print_scale corrects a marker sheet that printed at the wrong size."""
    side, depth, limit = QUALITY[quality]
    paths = sorted(map(str, paths))
    if len(paths) < 12:
        raise sfm.ScanError(f"There are only {len(paths)} photos. Take at least 24, and 36 to 72 for a good model.")
    if mode == "turntable":
        views, info = sfm.turntable_views(_spread(paths, limit), print_scale, side, _progress(log, 0, .15))
        region = dense.Region((0, 0), 72 * print_scale, -2.0, max_height)
        base = 0.0
    else:
        views, pts, info = sfm.handheld_views(_spread(paths, limit), work, print_scale, side,
                                              _progress(log, 0, .3))
        region = subject_region(views, pts, info["scale_known"])
        base = 0.0 if info["scale_known"] else None
    region = tighten(views, region, base is not None, _progress(log, .3, .4))
    cloud = dense.dense_cloud(views, region, flat_planes=base is not None, log=_progress(log, .4, .85))
    if base is not None:
        cloud = cloud[cloud[:, 2] > 1.0]  # drop the platter or floor itself
    if len(cloud) < 2000:
        raise sfm.ScanError("Too little of the object could be measured. It may be shiny, clear or a single plain "
                            "colour. Dust it with scanning spray or dry shampoo, or add bits of patterned tape.")
    log("Building the surface", .87)
    ext = np.linalg.norm(np.percentile(cloud[:, :3], 98, 0) - np.percentile(cloud[:, :3], 2, 0))
    voxel = max(ext / {"draft": 160, "normal": 260, "fine": 380}[quality], 0.25)
    pts = dense.clean_cloud(cloud, voxel)
    if len(pts) < 500:
        raise sfm.ScanError("Too little of the object could be measured. Try more photos and softer, even light.")
    mesh = surface.build_solid(pts, voxel, base, depth)
    info.update(points=len(pts), **surface.facts(mesh))
    log("Done", 1.0)
    return mesh, info


def tighten(views, region, has_floor, log):
    """A quick small-scale pass to find how much of the region the object really fills."""
    small = [v.resized(480) for v in _spread(views, 36)]
    cloud = dense.dense_cloud(small, region, has_floor, lambda m, f=0: log("Finding the object", f))
    if has_floor:
        cloud = cloud[cloud[:, 2] > 2.0]
    if len(cloud) < 500:
        return region
    pts = dense.clean_cloud(cloud, max(region.r / 60, 1.0))[:, :3]
    if len(pts) < 100:
        return region
    pad = 0.1 * region.r
    r = np.hypot(*(pts[:, :2] - region.c[:2]).T).max() + pad
    z0 = region.z0 if has_floor else max(region.z0, pts[:, 2].min() - pad)
    return dense.Region(region.c, min(r, region.r), z0, min(region.z1, pts[:, 2].max() + pad))


def subject_region(views, pts, has_floor):
    """The space around the point that all the photos look at."""
    C = np.array([v.center for v in views])
    d = np.array([v.R[2] for v in views])
    A = np.eye(3)[None] - d[:, :, None] * d[:, None, :]
    mid = np.linalg.lstsq(A.sum(0), (A @ C[:, :, None]).sum(0)[:, 0], rcond=None)[0]
    cam_r = np.median(np.linalg.norm(C - mid, axis=1))
    near = pts[np.linalg.norm(pts - mid, axis=1) < 0.6 * cam_r]
    if len(near) < 50:
        raise sfm.ScanError("The photos do not circle one subject. Keep it in the middle of every photo.")
    above = near[near[:, 2] > 3] if has_floor else near
    if len(above) < 50:
        raise sfm.ScanError("Nothing was found standing on the floor next to the scale card.")
    c = np.median(above, 0)
    r = min(np.percentile(np.hypot(*(above[:, :2] - c[:2]).T), 97) * 1.15, 0.6 * cam_r)
    lo, hi = np.percentile(above[:, 2], [1, 99.5])
    pad = 0.08 * (hi - lo)
    return dense.Region(c[:2], r, -2.0 if has_floor else lo - pad, hi + pad)
