// The printed marker disc: 200 mm across, 24 square markers near the edge, speckle inside.
// Millimetres, origin at the centre, +Y up the page. Shared by the page and the engine.
var Disc = {
  D: 200, N: 24, R: 84, SIZE: 17,
  BITS: [46386,3994,13101,39238,21662,31181,40494,50418,65242,53078,63889,4519,3767,10767,9393,9790,18021,26112,27742,30383,34443,45099,52437,56706], // OpenCV DICT_4X4_50, ids 0-23, 1 = white
  /** Corners of marker i: top-left, top-right, bottom-right, bottom-left. */
  corners(i) {
    const a = 2 * Math.PI * i / this.N, t = a - Math.PI / 2, c = Math.cos(t), s = Math.sin(t), h = this.SIZE / 2;
    return [[-h, h], [h, h], [h, -h], [-h, -h]].map(([x, y]) => [c * x - s * y + this.R * Math.cos(a), s * x + c * y + this.R * Math.sin(a)]);
  },
  /** A one-page PDF at true size, drawn as shapes so that it prints sharply. */
  pdf(paper) {
    const [W, H] = paper === 'a4' ? [210, 297] : [215.9, 279.4], k = 72 / 25.4, cx = W / 2, cy = H - 14 - 100, f = v => (v * k).toFixed(2);
    const P = (x, y) => `${f(cx + x)} ${f(cy + y)}`, poly = pts => pts.map((p, i) => P(...p) + (i ? ' l' : ' m')).join(' ') + ' h f\n';
    const circle = (x, y, r) => { const q = r * .5523; return `${P(x + r, y)} m ${P(x + r, y + q)} ${P(x + q, y + r)} ${P(x, y + r)} c ${P(x - q, y + r)} ${P(x - r, y + q)} ${P(x - r, y)} c ${P(x - r, y - q)} ${P(x - q, y - r)} ${P(x, y - r)} c ${P(x + q, y - r)} ${P(x + r, y - q)} ${P(x + r, y)} c h `; };
    let seed = 7, s = ''; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (const [r, n] of [[3, 260], [1.6, 900], [.8, 2200]]) for (let i = 0; i < n; i++) {
      const x = rnd() * 140 - 70, y = rnd() * 140 - 70, q = r * (.6 + .4 * rnd()), g = [.16, .37, .59, .78, 1][Math.floor(rnd() * 5)];
      if (Math.hypot(x, y) + r < 71) s += `${g} g ${circle(x, y, q)}f\n`;
    }
    for (let i = 0; i < this.N; i++) {
      const [a, b, , d] = this.corners(i), at = (u, v) => [a[0] + (b[0] - a[0]) * u / 6 + (d[0] - a[0]) * v / 6, a[1] + (b[1] - a[1]) * u / 6 + (d[1] - a[1]) * v / 6];
      const cell = (u0, v0, u1, v1) => poly([at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)]);
      s += '0 g ' + cell(0, 0, 6, 6) + '1 g ';
      for (let v = 0; v < 4; v++) for (let u = 0; u < 4; u++) if (this.BITS[i] >> (15 - v * 4 - u) & 1) s += cell(u + 1, v + 1, u + 2, v + 2);
    }
    s += `0 G .5 w ${circle(0, 0, 100)}S\n0 g ${f(cx - 50)} ${f(24)} ${f(100)} ${f(3)} re f\n`;
    s += `BT /F 10 Tf ${f(cx - 74)} ${f(18)} Td (Print at 100% \\(actual size\\). This bar must measure 100 mm. Cut out the circle.) Tj ET`;
    const objs = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${f(W)} ${f(H)}]/Contents 4 0 R/Resources<</Font<</F 5 0 R>>>>>>`,
      `<</Length ${s.length}>>\nstream\n${s}\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
    let out = '%PDF-1.4\n'; const at = [];
    objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const x = out.length;
    return out + `xref\n0 6\n0000000000 65535 f \n${at.map(a => String(a).padStart(10, '0') + ' 00000 n \n').join('')}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${x}\n%%EOF`;
  }
};
