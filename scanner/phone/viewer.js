// Shows the model standing on the printer's bed. Drag to turn, pinch or scroll to zoom.
const VS = `#version 300 es
in vec3 p; uniform mat4 M; out vec3 w; void main(){ w=p; gl_Position=M*vec4(p,1); }`;
const FS = `#version 300 es
precision highp float; in vec3 w; uniform vec3 eye; uniform vec4 flat_; out vec4 o;
void main(){ if(flat_.a>0.){ o=flat_; return; } vec3 n=normalize(cross(dFdx(w),dFdy(w))), v=normalize(eye-w); if(dot(n,v)<0.) n=-n;
 vec3 l=normalize(v+vec3(-.5,.2,.9)); float d=.32+.68*max(dot(n,l),0.); o=vec4(vec3(1.,.56,.32)*d,1); }`;
export class Viewer {
  constructor(cv) {
    this.cv = cv; const gl = this.gl = cv.getContext('webgl2', { antialias: true }); this.az = -1; this.el = .5; this.zoom = 1; this.n = 0;
    if (!gl) return;
    const p = this.p = gl.createProgram(); for (const [t, s] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]]) { const x = gl.createShader(t); gl.shaderSource(x, s); gl.compileShader(x); gl.attachShader(p, x); }
    gl.bindAttribLocation(p, 0, 'p'); gl.linkProgram(p); this.vb = gl.createBuffer(); this.ib = gl.createBuffer(); this.lb = gl.createBuffer();
    const pts = new Map(); let gap = 0;
    cv.onpointerdown = e => { cv.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); gap = 0; };
    cv.onpointermove = e => {
      const q = pts.get(e.pointerId); if (!q) return; const now = [e.clientX, e.clientY]; pts.set(e.pointerId, now);
      if (pts.size === 1) { this.az -= (now[0] - q[0]) * .01; this.el = Math.min(1.5, Math.max(-.2, this.el + (now[1] - q[1]) * .01)); }
      else { const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]); if (gap) this.zoom = Math.min(5, Math.max(.4, this.zoom * d / gap)); gap = d; }
      this.draw();
    };
    cv.onpointerup = cv.onpointercancel = e => { pts.delete(e.pointerId); gap = 0; };
    cv.onwheel = e => { e.preventDefault(); this.zoom = Math.min(5, Math.max(.4, this.zoom * Math.exp(-e.deltaY * .001))); this.draw(); };
    new ResizeObserver(() => this.draw()).observe(cv);
  }
  set(v, f, bed) {
    const gl = this.gl; if (!gl) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vb); gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, f, gl.STATIC_DRAW); this.n = f.length;
    let r = 0, h = 0; for (let i = 0; i < v.length; i += 3) { r = Math.max(r, Math.hypot(v[i], v[i + 1])); h = Math.max(h, v[i + 2]); } this.h = h; this.rad = Math.hypot(r, h / 2);
    const L = [], [x, y] = [bed[0] / 2, bed[1] / 2]; for (let a = -x; a <= x + .1; a += 20) L.push(a, -y, 0, a, y, 0); for (let a = -y; a <= y + .1; a += 20) L.push(-x, a, 0, x, a, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(L), gl.STATIC_DRAW); this.ln = L.length / 3; this.draw();
  }
  draw() {
    const { gl, cv } = this; if (!gl || !this.n || !cv.clientWidth) return; const k = Math.min(devicePixelRatio, 2), W = cv.width = cv.clientWidth * k, H = cv.height = cv.clientHeight * k;
    const D = this.rad * 3.4 / this.zoom * Math.max(1, H / W), c = Math.cos(this.el), e = [Math.cos(this.az) * c * D, Math.sin(this.az) * c * D, Math.sin(this.el) * D + this.h / 2];
    const z = [Math.cos(this.az) * c, Math.sin(this.az) * c, Math.sin(this.el)], x = [-Math.sin(this.az), Math.cos(this.az), 0], y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]], dot = a => -(a[0] * e[0] + a[1] * e[1] + a[2] * e[2]);
    const F = 2.4, n = D * .05, f = D * 4 + 800, a = F * H / W, C = (f + n) / (n - f), E = 2 * f * n / (n - f), M = [];
    for (let i = 0; i < 3; i++) M.push(a * x[i], F * y[i], C * z[i], -z[i]); M.push(a * dot(x), F * dot(y), C * dot(z) + E, -dot(z));
    gl.viewport(0, 0, W, H); gl.clearColor(.03, .14, .145, 1); gl.enable(gl.DEPTH_TEST); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT); gl.useProgram(this.p); gl.enableVertexAttribArray(0);
    const u = s => gl.getUniformLocation(this.p, s); gl.uniformMatrix4fv(u('M'), false, M); gl.uniform3fv(u('eye'), e);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lb); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0); gl.uniform4f(u('flat_'), .25, .47, .46, 1); gl.drawArrays(gl.LINES, 0, this.ln);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vb); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0); gl.uniform4f(u('flat_'), 0, 0, 0, 0); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ib); gl.drawElements(gl.TRIANGLES, this.n, gl.UNSIGNED_INT, 0);
  }
}
