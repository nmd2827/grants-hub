import * as T from './three/three.bundle.js';

/** Shows a model standing on the printer's bed. Drag to turn, pinch or scroll to zoom. */
export function makeViewer(box, bed) {
  const css = getComputedStyle(document.documentElement), dark = matchMedia('(prefers-color-scheme:dark)').matches;
  let gl;
  try { gl = new T.WebGLRenderer({ antialias: true, alpha: true }); }
  catch { box.textContent = 'This browser cannot show 3D. You can still download the file.'; return { load: async () => {}, close() {} }; }
  gl.setPixelRatio(Math.min(devicePixelRatio, 2)); box.append(gl.domElement);
  const scene = new T.Scene(), cam = new T.PerspectiveCamera(40, 1, .5, 20000); cam.up.set(0, 0, 1);
  const ctl = new T.OrbitControls(cam, gl.domElement);
  const key = new T.DirectionalLight(0xffffff, 2.4); key.position.set(-.6, -1, 1.4); cam.add(key); scene.add(cam, new T.HemisphereLight(0xffffff, 0x667777, 1.3));
  const [bx, by, bz] = bed, line = dark ? 0x55696b : 0x9db0ae;
  const grid = new T.GridHelper(Math.max(bx, by), Math.round(Math.max(bx, by) / 10), line, dark ? 0x2c383a : 0xd3dddb); grid.rotation.x = Math.PI / 2;
  const cage = new T.LineSegments(new T.EdgesGeometry(new T.BoxGeometry(bx, by, bz)), new T.LineBasicMaterial({ color: line })); cage.position.z = bz / 2; scene.add(grid, cage);
  let mesh = null, on = true, first = true;
  const paint = () => { if (on) gl.render(scene, cam); };
  ctl.addEventListener('change', paint);
  const ro = new ResizeObserver(() => { const w = box.clientWidth, h = box.clientHeight; gl.setSize(w, h); cam.aspect = w / h; cam.updateProjectionMatrix(); paint(); }); ro.observe(box);
  return {
    async load(url) {
      const r = await fetch(url); if (!r.ok) throw new Error('The model could not be shown.');
      const g = new T.STLLoader().parse(await r.arrayBuffer()); if (!on) return g.dispose();
      if (mesh) { scene.remove(mesh); mesh.geometry.dispose(); }
      mesh = new T.Mesh(g, new T.MeshStandardMaterial({ color: 0xe0733a, roughness: .75 })); scene.add(mesh); g.computeBoundingSphere();
      if (first) { const { center: c, radius: R } = g.boundingSphere; ctl.target.copy(c); cam.position.set(c.x - R * 1.6, c.y - R * 2.6, c.z + R * 1.5); first = false; }
      ctl.update(); paint();
    },
    close() { on = false; ro.disconnect(); ctl.dispose(); mesh?.geometry.dispose(); gl.dispose(); }
  };
}

