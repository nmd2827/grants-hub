// Measures depth on the phone's graphics chip. Each photo is compared with four neighbours over many
// candidate planes; where small patches agree best is where the surface is.
const VERT = `#version 300 es
in vec2 p; void main(){ gl_Position=vec4(p,0,1); }`;
const FRAG = `#version 300 es
precision highp float; precision highp int; precision highp sampler2DArray;
uniform sampler2DArray tex; uniform sampler2D prev;
uniform float T, S; uniform int ref; uniform ivec4 nb; uniform vec4 has;
uniform mat3 A[4]; uniform vec3 B[4];
uniform vec2 inv; uniform vec3 mz; uniform vec2 hz;    // front planes: 1/depth; flat planes: normal, offset
uniform vec2 count;                                      // how many of each
uniform float start; uniform int steps; uniform int mode; uniform float jump;
uniform vec3 crop[5];                                    // offset and scale of each crop in its photo
out vec4 outp;
vec2 pack16(float v){ v=clamp(v,0.,1.)*65535.; float hi=floor(v/256.); return vec2(hi,floor(v-hi*256.+.5))/255.; }
float unpack16(vec2 c){ c=floor(c*255.+.5); return (c.x*256.+c.y)/65535.; }
float g[25]; float gm, gv; vec3 P;
float read(int layer, vec2 q){ return textureLod(tex, vec3((q+.5)/T, float(layer)), 0.).r*255.; }
void patchRef(){ gm=0.; gv=0.; for(int i=0;i<25;i++){ vec2 o=vec2(i%5-2,i/5-2)*S; float a=read(ref,P.xy+o); g[i]=a; gm+=a; gv+=a*a; } gm/=25.; gv=gv/25.-gm*gm; }
float ncc(int j, vec2 q, vec2 dx, vec2 dy){
  if(q.x<4.||q.y<4.||q.x>T-5.||q.y>T-5.) return -1.;
  float m=0.,v=0.,c=0.;
  for(int i=0;i<25;i++){ vec2 o=vec2(i%5-2,i/5-2)*S; float b=read(nb[j],q+dx*o.x+dy*o.y); m+=b; v+=b*b; c+=b*g[i]; }
  m/=25.; v=v/25.-m*m; return (c/25.-m*gm)/sqrt(max(gv,1.)*max(v,1.));
}
float score(float u, bool flatp){
  vec3 m; float w;
  if(flatp){ m=mz; float d=hz.x+hz.y*u; if(abs(d)<1e-3) return -1.; w=1./d; } else { m=vec3(0,0,1); w=mix(inv.x,inv.y,u/(count.x-1.)); }
  if(dot(m,P)*w<=0.) return -1.;
  vec4 s=vec4(-1.);
  for(int j=0;j<4;j++){ if(has[j]<.5) continue;
    vec3 k=B[j]*w, a=A[j]*P+k*dot(m,P), px=P+vec3(4,0,0), py=P+vec3(0,4,0), b=A[j]*px+k*dot(m,px), c=A[j]*py+k*dot(m,py);
    if(a.z<=0.||b.z<=0.||c.z<=0.) continue;
    vec2 q=a.xy/a.z; s[j]=ncc(j,q,(b.xy/b.z-q)/4.,(c.xy/c.z-q)/4.);
  }
  float L=has[0]+has[1]>0.?(s.x*has.x+s.y*has.y)/max(has.x+has.y,1.):-1., R=has[2]+has[3]>0.?(s.z*has.z+s.w*has.w)/max(has.z+has.w,1.):-1.;
  return max(L,R);
}
void main(){
  P=vec3(gl_FragCoord.xy-.5,1.); patchRef(); if(gv<3.){ outp=vec4(0); return; }
  vec4 old = mode==1 ? textureLod(prev,gl_FragCoord.xy/T,0.) : texelFetch(prev,ivec2(gl_FragCoord.xy),0);
  float bi=unpack16(old.xy)*512., bs=unpack16(old.zw);
  if(mode==2){                                           // background that did not move with the object
    float st=-1.; for(int j=0;j<4;j++) if(has[j]>.5 && crop[j+1].z>0.){ float r=crop[0].z/crop[j+1].z; vec2 q=(P.xy*crop[0].z+crop[0].xy-crop[j+1].xy)/crop[j+1].z; st=max(st,ncc(j,q,vec2(r,0),vec2(0,r))); }
    if(st>.5&&st>bs-.1) outp=vec4(0); else outp=old; return;
  }
  bool flatp; float from=start, d=1.; int n=steps;
  if(mode==1){ if(bs<=.2){ outp=vec4(0); return; } flatp=bi>=count.x; from=bi-(flatp?count.x:0.)-jump*float(steps-1)/2.; d=jump; bs=0.; }
  else flatp=start>=count.x;
  float lim=(flatp?count.y:count.x)-1., off=flatp?count.x:0.; if(mode==0) from-=off;
  float a=-1.,b=-1.;
  for(int i=-1;i<=n;i++){ float u=from+float(i)*d, c=(u<0.||u>lim)?-1.:score(u,flatp);
    if(i>=1 && b>bs){ float e=a-2.*b+c; bs=b; bi=off+u-d+(e<-1e-5?clamp(.5*(a-c)/e,-.5,.5):0.)*d; }
    a=b; b=c; }
  outp=vec4(pack16(max(bi,0.)/512.),pack16(max(bs,0.)));
}`;

export class DepthEngine {
  constructor() {
    const gl = this.gl = document.createElement('canvas').getContext('webgl2', { antialias: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('This browser can’t use the graphics chip for 3D. Update it, or try Chrome or Safari.');
    const pr = this.pr = gl.createProgram();
    for (const [t, s] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error('Graphics setup failed: ' + gl.getShaderInfoLog(o)); gl.attachShader(pr, o); }
    gl.linkProgram(pr); if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error('Graphics setup failed: ' + gl.getProgramInfoLog(pr));
    gl.useProgram(pr); gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const l = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 2, gl.FLOAT, false, 0, 0);
    this.u = n => gl.getUniformLocation(pr, n); this.fb = gl.createFramebuffer(); this.made = [];
  }
  tex(target, linear) {
    const gl = this.gl, t = gl.createTexture(); this.made.push(t); gl.bindTexture(target, t);
    for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(target, k, linear ? gl.LINEAR : gl.NEAREST);
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(target, k, gl.CLAMP_TO_EDGE);
    return t;
  }
  stack(data, T, n) {
    const gl = this.gl; gl.activeTexture(gl.TEXTURE0); const t = this.tex(gl.TEXTURE_2D_ARRAY, true); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.R8, T, T, n, 0, gl.RED, gl.UNSIGNED_BYTE, data); return t;
  }
  target(T) { const gl = this.gl; gl.activeTexture(gl.TEXTURE1); const t = this.tex(gl.TEXTURE_2D, false); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, T, T, 0, gl.RGBA, gl.UNSIGNED_BYTE, null); return t; }

  /** Depth maps for all views (0 = unknown). fine: search at half size first, then sharpen at full size. */
  async run(views, data, T, region, { fine = true, only = views.map((_, i) => i), step = .6, onProgress = () => {}, alive = () => true } = {}) {
    const gl = this.gl, half = fine ? T / 2 : T, n = views.length;
    const big = this.stack(data, T, n); let small = big;
    if (fine) { const d = new Uint8Array(n * half * half); for (let i = 0, k = 0; i < n; i++) for (let y = 0; y < half; y++) for (let x = 0; x < half; x++) { const a = i * T * T + 2 * y * T + 2 * x; d[k++] = (data[a] + data[a + 1] + data[a + T] + data[a + T + 1] + 2) >> 2; } small = this.stack(d, half, n); }
    const tgt = { [half]: [this.target(half), this.target(half)], ...(fine ? { [T]: [this.target(T), this.target(T)] } : {}) };
    const mid = [0, 0, (region.z0 + region.z1) / 2], depths = views.map(() => null), px = new Uint8Array(T * T * 4);
    for (let q = 0; q < only.length; q++) {
      if (!alive()) return null;
      const i = only[q], pick = sides(views, i, mid), nb = pick.flat(); depths[i] = new Float32Array(T * T);
      if (nb.some(j => j >= 0)) {
        const base = median(nb.filter(j => j >= 0).map(j => dist(views[j].C, views[i].C))), v0 = scaled(views[i], half / T);
        const near = Math.max(v0.near, 1), far = Math.max(v0.far, near + 1), du = step / (v0.f * base), m = 2 * near * far / (near + far);
        const nf = clamp((1 / near - 1 / far) / du, 16, 240), nh = clamp((region.z1 - region.z0) / (step * m * m / (v0.f * base)), 12, 200);
        const plan = { inv: [1 / far, 1 / near], nf, nh, dh: (region.z1 - region.z0) / (nh - 1), nb };
        let cur = 0; const t0 = tgt[half];
        this.setup(views, i, half / T, half, small, plan, region);
        this.clear(t0[0], half);
        for (let s = 0; s < nf + nh;) { const end = s < nf ? nf : nf + nh, c = Math.min(12, end - s); this.draw(t0[cur], t0[1 - cur], half, 0, s, c); cur = 1 - cur; s += c; gl.flush(); }
        let last = t0[cur];
        if (fine) { this.setup(views, i, 1, T, big, plan, region); this.draw(last, tgt[T][0], T, 1, 0, 9, .5); last = tgt[T][0]; this.draw(last, tgt[T][1], T, 2, 0, 0); }
        else this.draw(last, t0[1 - cur], T, 2, 0, 0);
        gl.readPixels(0, 0, T, T, gl.RGBA, gl.UNSIGNED_BYTE, px);
        this.decode(px, views[i], plan, region, T, depths[i]);
      }
      onProgress((q + 1) / only.length); await new Promise(r => setTimeout(r));
      if (gl.isContextLost()) throw new Error('The phone ran short of graphics memory. Close other tabs and apps, then try again.');
    }
    this.made.forEach(t => gl.deleteTexture(t)); this.made = [];
    return depths;
  }
  setup(views, i, k, T, tex, p, region) {
    const gl = this.gl, u = this.u, v = scaled(views[i], k), A = [], B = [], has = [], crop = [views[i], ...p.nb.map(j => views[j])];
    for (const j of p.nb) {
      has.push(j >= 0 ? 1 : 0); if (j < 0) { A.push(...Array(9).fill(0)); B.push(0, 0, 0); continue; }
      const w = scaled(views[j], k), R = mulT(w.R, v.R), t = [0, 1, 2].map(r => w.t[r] - (R[3 * r] * v.t[0] + R[3 * r + 1] * v.t[1] + R[3 * r + 2] * v.t[2]));
      const KR = pre(w, R); for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) A.push(c === 0 ? KR[3 * r] / v.f : c === 1 ? KR[3 * r + 1] / v.f : KR[3 * r + 2] - KR[3 * r] * v.cx / v.f - KR[3 * r + 1] * v.cy / v.f);
      B.push(w.f * t[0] + w.cx * t[2], w.f * t[1] + w.cy * t[2], t[2]);
    }
    const nr = [v.R[2], v.R[5], v.R[8]];
    p.flat = [region.z0 + nr[0] * v.t[0] + nr[1] * v.t[1] + nr[2] * v.t[2], p.dh]; p.nr = nr;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    gl.uniform1i(u('tex'), 0); gl.uniform1i(u('prev'), 1); gl.uniform1f(u('T'), T); gl.uniform1f(u('S'), 2); gl.uniform1i(u('ref'), i);
    gl.uniform4iv(u('nb'), p.nb.map(j => Math.max(j, 0))); gl.uniform4fv(u('has'), has); gl.uniformMatrix3fv(u('A'), false, A); gl.uniform3fv(u('B'), B);
    gl.uniform2fv(u('inv'), p.inv); gl.uniform3f(u('mz'), nr[0] / v.f, nr[1] / v.f, nr[2] - nr[0] * v.cx / v.f - nr[1] * v.cy / v.f); gl.uniform2fv(u('hz'), p.flat); gl.uniform2f(u('count'), p.nf, p.nh);
    gl.uniform3fv(u('crop'), crop.flatMap(c => c && c.size === views[i].size ? [c.ox, c.oy, c.s / k] : [0, 0, 0]));
  }
  into(t, T) { const gl = this.gl; gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); gl.viewport(0, 0, T, T); }
  clear(t, T) { this.into(t, T); this.gl.clearColor(0, 0, 0, 0); this.gl.clear(this.gl.COLOR_BUFFER_BIT); }
  draw(from, to, T, mode, start, steps, jump = 1) {
    const gl = this.gl, u = this.u; this.into(to, T); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, from);
    gl.uniform1i(u('mode'), mode); gl.uniform1f(u('start'), start); gl.uniform1i(u('steps'), steps); gl.uniform1f(u('jump'), jump); gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  decode(px, v, p, region, T, out) {
    for (let y = 0, i = 0; y < T; y++) for (let x = 0; x < T; x++, i++) {
      const s = (px[4 * i + 2] * 256 + px[4 * i + 3]) / 65535; if (s < .6) continue;
      const u = (px[4 * i] * 256 + px[4 * i + 1]) / 65535 * 512, a = (x - v.cx) / v.f, b = (y - v.cy) / v.f; let z;
      if (u < p.nf - .5) z = 1 / (p.inv[0] + (p.inv[1] - p.inv[0]) * u / (p.nf - 1)); else z = (p.flat[0] + p.dh * (u - p.nf)) / (p.nr[0] * a + p.nr[1] * b + p.nr[2]);
      if (!(z > 0)) continue;
      const X = a * z - v.t[0], Y = b * z - v.t[1], Z = z - v.t[2], R = v.R, wz = R[2] * X + R[5] * Y + R[8] * Z;
      if (wz >= region.z0 && wz <= region.z1 && Math.hypot(R[0] * X + R[3] * Y + R[6] * Z, R[1] * X + R[4] * Y + R[7] * Z) <= region.r) out[i] = z;
    }
  }
  close() { this.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
}
const clamp = (v, a, b) => Math.round(Math.min(b, Math.max(a, v)));
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const median = a => a.sort((x, y) => x - y)[a.length >> 1];
const scaled = (v, k) => ({ ...v, f: v.f * k, cx: (v.cx + .5) * k - .5, cy: (v.cy + .5) * k - .5 });
const mulT = (a, b) => { const o = []; for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o.push(a[3 * r] * b[3 * c] + a[3 * r + 1] * b[3 * c + 1] + a[3 * r + 2] * b[3 * c + 2]); return o; };
const pre = (v, R) => [0, 1, 2].map(c => v.f * R[c] + v.cx * R[6 + c]).concat([0, 1, 2].map(c => v.f * R[3 + c] + v.cy * R[6 + c]), R.slice(6));
/** Two neighbours to the left and two to the right, ideally about 11 degrees away. -1 = none. */
function sides(views, i, mid) {
  const dir = v => { const d = v.C.map((c, k) => c - mid[k]), n = Math.hypot(...d); return d.map(x => x / n); }, me = dir(views[i]), R = views[i].R, L = [], Q = [];
  views.map((v, j) => { const d = dir(v); return [Math.acos(Math.min(1, d[0] * me[0] + d[1] * me[1] + d[2] * me[2])) * 57.3, j]; }).filter(a => a[0] >= 4 && a[0] <= 30 && a[1] !== i).sort((a, b) => Math.abs(a[0] - 11) - Math.abs(b[0] - 11))
    .forEach(([, j]) => { const c = views[j].C, s = [0, 1, 2].reduce((t, k) => t + (c[k] - views[i].C[k]) * R[k], 0) < 0 ? L : Q; if (s.length < 2) s.push(j); });
  return [L, Q].map(s => [s[0] ?? -1, s[1] ?? -1]);
}
