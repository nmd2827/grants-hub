"""Turn surface points into one closed solid, and prepare solids for printing."""
import cv2
import numpy as np
import trimesh
from scipy import ndimage

from .sfm import ScanError


def footprint_points(cloud, voxel, base_z):
    """Downward-facing points under the object, where no photo can see."""
    low = cloud[cloud[:, 2] < base_z + max(5.0, 6 * voxel)][:, :2]
    if len(low) < 20:
        return np.zeros((0, 6))
    cell, pad = max(1.0, voxel), 12
    o = low.min(0) - pad * cell
    n = np.ceil((low.max(0) - o) / cell).astype(int) + pad
    g = np.zeros(n, np.uint8)
    g[tuple(((low - o) / cell).astype(int).T)] = 1
    disk = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    filled = ndimage.binary_fill_holes(cv2.morphologyEx(g, cv2.MORPH_CLOSE, disk)).astype(np.uint8)
    hull = np.zeros_like(filled)
    ij = np.argwhere(g)[:, ::-1].astype(np.int32)
    cv2.fillConvexPoly(hull, cv2.convexHull(ij), 1)
    if filled.sum() < 0.4 * hull.sum():
        filled = hull
    xy = (np.argwhere(filled) + .5) * cell + o
    return np.c_[xy, np.full(len(xy), base_z), np.tile([0, 0, -1.0], (len(xy), 1))]


def poisson(points, depth=9):
    import pymeshlab
    ms = pymeshlab.MeshSet()
    ms.add_mesh(pymeshlab.Mesh(vertex_matrix=points[:, :3], v_normals_matrix=points[:, 3:]))
    ms.generate_surface_reconstruction_screened_poisson(depth=depth, samplespernode=2.0, pointweight=4.0,
                                                        preclean=True)
    m = ms.current_mesh()
    return trimesh.Trimesh(m.vertex_matrix(), m.face_matrix())


def _manifold(mesh):
    import manifold3d as mf
    try:
        m = mf.Manifold(mf.Mesh(np.asarray(mesh.vertices, np.float32), np.asarray(mesh.faces, np.uint32)))
    except Exception:  # manifold3d raises its own error type, which older versions do not have
        return None
    return m if m.status() == mf.Error.NoError and not m.is_empty() and m.volume() > 0 else None


def as_solid(mesh):
    """A closed solid from the mesh: as it is, else tidied, else rebuilt from small cubes."""
    solid = _manifold(mesh)
    if solid is not None:
        return solid
    tidy = mesh.copy()
    tidy.merge_vertices()
    tidy.update_faces(tidy.nondegenerate_faces() & tidy.unique_faces())
    parts = trimesh.graph.connected_components(tidy.face_adjacency, nodes=np.arange(len(tidy.faces)), min_len=50)
    if len(parts):
        big = max(map(len, parts))
        tidy.update_faces(np.concatenate([p for p in parts if len(p) > 0.02 * big]))
        tidy.remove_unreferenced_vertices()
    tidy.fill_holes()
    trimesh.repair.fix_normals(tidy)
    solid = _manifold(tidy) or _manifold(_from_cubes(tidy))
    if solid is None:
        raise ScanError("The surface has gaps that could not be closed. Add photos of the parts that look wrong.")
    return solid


def _from_cubes(mesh, cells=260):
    from skimage.measure import marching_cubes
    pitch = float(max(mesh.extents)) / cells
    vox = mesh.voxelized(pitch)
    grid = np.pad(vox.matrix, 3)
    grid = ndimage.binary_fill_holes(ndimage.binary_closing(grid))
    # the surface shell is one cube thick, so take half of it back
    field = ndimage.distance_transform_edt(grid) - ndimage.distance_transform_edt(~grid)
    v, f, _, _ = marching_cubes(ndimage.gaussian_filter(field.astype(np.float32), 0.8), 0.5)
    m = trimesh.Trimesh((v - 3) * pitch + vox.transform[:3, 3], f)
    if m.volume < 0:
        m.invert()
    return m


def as_mesh(solid):
    m = solid.to_mesh()
    return trimesh.Trimesh(np.asarray(m.vert_properties)[:, :3], np.asarray(m.tri_verts))


def biggest_parts(solid, frac=0.02):
    parts = solid.decompose()
    if len(parts) < 2:
        return solid
    vols = [p.volume() for p in parts]
    keep = [p for p, v in zip(parts, vols) if v >= frac * max(vols)]
    import manifold3d as mf
    return mf.Manifold.batch_boolean(keep, mf.OpType.Add)


def build_solid(cloud, voxel, base_z=None, depth=9):
    pts = cloud
    if base_z is not None:
        pts = np.r_[cloud, footprint_points(cloud, voxel, base_z)]
    solid = as_solid(poisson(pts, depth))
    if base_z is not None:
        solid = solid.trim_by_plane((0, 0, 1), base_z)
    solid = biggest_parts(solid)
    if solid.is_empty():
        raise ScanError("No solid object was found in the scan.")
    return as_mesh(solid)


# ---- preparing for the printer -------------------------------------------------------------

def prepare(mesh, rotate=(0, 0, 0), height=None, scale=1.0, cut_base=0.0, smooth=0, max_faces=None):
    """Apply the choices from the Print screen. Always ends sitting on the bed, centred."""
    m = mesh.copy()
    for axis, deg in zip(np.eye(3), rotate):
        if deg:
            m.apply_transform(trimesh.transformations.rotation_matrix(np.radians(deg), axis))
    if smooth:
        trimesh.smoothing.filter_taubin(m, lamb=0.5, nu=0.53, iterations=int(smooth) * 5)
    if max_faces and len(m.faces) > max_faces:
        import fast_simplification
        v, f = fast_simplification.simplify(m.vertices.astype(np.float32), m.faces, target_count=int(max_faces))
        m = trimesh.Trimesh(v, f)
    m.apply_scale((height / m.extents[2]) if height else scale)
    m.apply_translation(-m.bounds[0])
    solid = as_solid(m)
    if cut_base:
        if cut_base >= m.extents[2]:
            raise ScanError("That would cut away the whole model.")
        solid = solid.trim_by_plane((0, 0, 1), float(cut_base))
    m = as_mesh(solid)
    lo, hi = m.bounds
    m.apply_translation([-(lo[0] + hi[0]) / 2, -(lo[1] + hi[1]) / 2, -lo[2]])
    return m


def split_for_bed(mesh, bed):
    """Cut a model that is too big into blocks that each fit the bed."""
    solid = as_solid(mesh)
    lo, hi = mesh.bounds
    n = np.maximum(1, np.ceil((hi - lo) / np.asarray(bed, float) - 1e-6)).astype(int)
    if n.prod() > 64:
        raise ScanError("That size needs more than 64 pieces. Scale it down first.")
    step, out = (hi - lo) / n, []
    for idx in np.ndindex(*n):
        s = solid
        for ax in range(3):
            e = np.eye(3)[ax]
            if idx[ax] > 0:
                s = s.trim_by_plane(tuple(e), float(lo[ax] + idx[ax] * step[ax]))
            if idx[ax] < n[ax] - 1:
                s = s.trim_by_plane(tuple(-e), float(-(lo[ax] + (idx[ax] + 1) * step[ax])))
        if not s.is_empty() and s.volume() > 1:
            p = as_mesh(s)
            p.apply_translation([*-p.bounds.mean(0)[:2], -p.bounds[0][2]])
            out.append(("".join("ABCDEFGH"[min(i, 7)] if k == 0 else str(i + 1) for k, i in enumerate(idx)), p))
    return out


def facts(mesh, bed=None):
    e = mesh.extents
    d = {"size_mm": [round(float(x), 1) for x in e], "faces": len(mesh.faces),
         "watertight": bool(mesh.is_watertight), "volume_cm3": round(float(mesh.volume) / 1000, 1)}
    if bed is not None:
        flat = e[2] <= bed[2] and ((e[0] <= bed[0] and e[1] <= bed[1]) or (e[1] <= bed[0] and e[0] <= bed[1]))
        d["fits"] = bool(flat)
        d["fit_scale"] = round(float(min(bed[0] / e[0], bed[1] / e[1], bed[2] / e[2])) * 0.98, 4)
    return d
