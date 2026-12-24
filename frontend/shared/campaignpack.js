/**
 * Il disegno di un pacchetto di carte, comune ai due client: un torrione merlato del colore
 * del pacchetto (--tint), con un medaglione e un nastro di pergamena, da cui spuntano i dorsi.
 * Stesso linguaggio della cornice delle carte (cardart.js → FRAME_SVG): facce piatte, più
 * chiare verso la luce in alto a sinistra, e un filo scuro intorno.
 *
 * I due gruppi `.bk-cards` e `.bk-tower` li muove l'animazione di apertura (campaign.css).
 */
const CampaignPack = (() => {
  const LINE = '#2c1709', GOLD = '#d9a424', PAPER = '#cfa369', PAPER_DARK = '#a87c4c';
  const GRAIN = '/assets/images/ui/grain.png';
  const f1 = n => Math.round(n * 10) / 10;
  const pts = P => P.map(p => p.map(f1).join(',')).join(' ');

  const light = [-0.55, -0.83], len = Math.hypot(...light);
  /** Velo chiaro o scuro di una faccia che guarda verso (ox, oy). */
  function facet(ox, oy) {
    const lit = (ox * light[0] + oy * light[1]) / len / (Math.hypot(ox, oy) || 1);
    return lit >= 0 ? `rgba(255,226,186,${(0.04 + 0.26 * lit).toFixed(3)})` : `rgba(14,4,0,${(0.08 - 0.34 * lit).toFixed(3)})`;
  }
  const poly = (P, fill) => `<polygon points="${pts(P)}" fill="${fill}"/>`;
  const tinted = P => `<polygon points="${pts(P)}" style="fill:var(--tint)"/>`;
  const line = (P, w) => `<polygon points="${pts(P)}" fill="none" stroke="${LINE}" stroke-width="${w}"/>`;
  const octagon = (cx, cy, r) => [[-0.414, -1], [0.414, -1], [1, -0.414], [1, 0.414], [0.414, 1], [-0.414, 1], [-1, 0.414], [-1, -0.414]]
    .map(([x, y]) => [cx + x * r, cy + y * r]);

  // ── Il torrione: uguale per tutti, costruito una volta sola ──────────────

  const X0 = 8, X1 = 242, TOP = 92, FLOOR = 116, Y1 = 376, T = 13, MERLONS = 4;

  const TOWER = (() => {
    const u = (X1 - X0) / (2 * MERLONS - 1), rim = [];
    let merlons = '';
    for (let i = 0; i < MERLONS; i++) {
      const l = X0 + 2 * i * u, r = l + u, last = i === MERLONS - 1;
      rim.push([l, TOP], [r, TOP]);
      merlons += poly([[l, TOP], [r, TOP], [r - 5, TOP + 6], [l + 5, TOP + 6]], facet(0, -1))
        + poly([[l, TOP], [l + 5, TOP + 6], [l + 5, FLOOR + T], [l, FLOOR]], facet(-1, 0))
        + poly([[r, TOP], [r, FLOOR], [r - 5, FLOOR + T], [r - 5, TOP + 6]], facet(1, 0));
      if (last) continue;
      rim.push([r, FLOOR], [r + u, FLOOR]);
      merlons += poly([[r, FLOOR], [r + u, FLOOR], [r + u + 5, FLOOR + T], [r - 5, FLOOR + T]], facet(0, -1));
    }
    const wall = [...rim, [X1, Y1 - 10], [X1 - 10, Y1], [X0 + 10, Y1], [X0, Y1 - 10]];
    const l = X0 + T, r = X1 - T, b = Y1 - T;
    const sides = poly([[X0, FLOOR], [l, FLOOR + T], [l, b], [X0, Y1 - 10]], facet(-1, 0))
      + poly([[X1, FLOOR], [r, FLOOR + T], [r, b], [X1, Y1 - 10]], facet(1, 0))
      + poly([[X0 + 10, Y1], [X1 - 10, Y1], [r, b], [l, b]], facet(0, 1))
      + poly([[X0, Y1 - 10], [X0 + 10, Y1], [l, b]], facet(-1, 1)) + poly([[X1, Y1 - 10], [X1 - 10, Y1], [r, b]], facet(1, 1));
    // Mattoni a chiazze, come sulla pergamena delle carte
    const bricks = [[30, 150, 34], [68, 150, 22], [42, 166, 30], [30, 252, 26], [60, 252, 34], [36, 268, 30], [186, 150, 34], [178, 166, 40],
      [196, 182, 26], [176, 252, 42], [190, 268, 30], [62, 341, 36], [102, 341, 30], [150, 341, 34]]
      .map(([x, y, w]) => `<path d="M${x} ${y + 13}V${y}H${x + w}" stroke="rgba(255,226,186,.17)"/><path d="M${x + w} ${y}V${y + 13}H${x}" stroke="rgba(14,4,0,.34)"/>`).join('');
    const spike = (x, dx) => {
      const A = [x + dx * 17, b], B = [x, b - 17], P = [x + dx * 29, b - 29];
      return tinted([[x, b], A, P, B]) + poly([[x, b], A, P], facet(0, 1)) + poly([[x, b], P, B], facet(-dx, 0))
        + `<polyline points="${pts([A, P, B])}" fill="none" stroke="${LINE}" stroke-width="1.6"/>`;
    };
    return poly(wall.map(([x, y]) => [x, y - 5]), 'rgba(20,8,0,.35)') + tinted(wall) + merlons + sides
      + `<g fill="none" stroke-width="1.7">${bricks}</g>` + line([[l, FLOOR + T], [r, FLOOR + T], [r, b], [l, b]], 1.4)
      + spike(l, 1) + spike(r, -1) + poly(wall, 'url(#GRAIN)') + line(wall, 2.6);
  })();

  // ── Le parti che cambiano da un pacchetto all'altro ──────────────────────

  function medallion(cx, cy, r, artId, clip) {
    const out = octagon(cx, cy, r), inn = octagon(cx, cy, r * 0.84);
    const ring = out.map((p, i) => {
      const j = (i + 1) % 8, side = [p, out[j], inn[j], inn[i]];
      return poly(side, GOLD) + poly(side, facet((p[0] + out[j][0]) / 2 - cx, (p[1] + out[j][1]) / 2 - cy));
    }).join('');
    return `<clipPath id="${clip}"><polygon points="${pts(inn)}"/></clipPath>${poly(inn, '#5a3e2a')}
      <circle cx="${cx}" cy="${cy}" r="${r * 0.8}" fill="url(#${clip}g)"/>
      <image href="${CardArt.miniUrl(artId)}" x="${cx - r}" y="${cy - r * 0.86}" width="${2 * r}" height="${r * 1.72}" preserveAspectRatio="xMidYMid slice" clip-path="url(#${clip})"/>
      ${ring}${line(out, 2.2)}${line(inn, 1.6)}`;
  }

  function ribbon(cx, cy, w, hh, text, clip) {
    const l = cx - w / 2, r = cx + w / 2, t = cy - hh / 2, b = cy + hh / 2;
    const size = Math.min(hh * 0.7, (w - 16) * 1.42 / text.length);
    const tails = [[l, -1], [r, 1]].map(([x, d]) => {
      const tail = [[x - d * 16, t + 8], [x + d * 13, t + 8], [x + d * 4, cy + 8], [x + d * 13, b + 8], [x - d * 16, b + 8]];
      return poly(tail, PAPER_DARK) + line(tail, 1.8) + poly([[x, b], [x - d * 16, b], [x - d * 16, b + 8]], '#4a2c15');
    }).join('');
    const band = [[l, t], [r, t], [r, b], [l, b]];
    return `${tails}${poly(band, PAPER)}<clipPath id="${clip}"><polygon points="${pts(band)}"/></clipPath>
      <image href="${CardArt.miniUrl('sfondo')}" x="${l}" y="${t - 90}" width="${w}" height="${w * 1.4}" preserveAspectRatio="xMidYMid slice" clip-path="url(#${clip})" opacity=".8"/>
      ${poly([[l, t], [r, t], [r, t + 3], [l, t + 3]], 'rgba(255,244,220,.45)')}${poly([[l, b - 4], [r, b - 4], [r, b], [l, b]], 'rgba(60,30,8,.3)')}${line(band, 2)}
      <text x="${cx}" y="${f1(cy + size * 0.34)}" text-anchor="middle" font-size="${f1(size)}">${text.toUpperCase()}</text>`;
  }

  const back = (x, y, turn) => `<g transform="rotate(${turn} ${x + 87} ${y + 270})"><image href="${CardArt.miniUrl('retro')}" x="${x}" y="${y}" width="174" height="243" preserveAspectRatio="none"/></g>`;

  let made = 0;   // ogni disegno ha i suoi id: nella stessa pagina ce ne sono tanti

  /** Il disegno (testo SVG) di un pacchetto {art, label}. */
  function svg(p) {
    const id = `pk${++made}`;
    return `<svg viewBox="0 0 250 385" aria-hidden="true">
      <defs><pattern id="${id}n" width="180" height="180" patternUnits="userSpaceOnUse"><image href="${GRAIN}" width="180" height="180"/></pattern>
        <radialGradient id="${id}mg"><stop offset="0" stop-color="#ffeccd" stop-opacity=".34"/><stop offset="1" stop-color="#ffeccd" stop-opacity="0"/></radialGradient></defs>
      <g class="bk-cards">${back(35, 14, -7)}${back(41, 14, 7)}${back(38, 3, 0)}</g>
      <g class="bk-tower">${TOWER.replace('#GRAIN', `#${id}n`)}${medallion(125, 206, 72, p.art, `${id}m`)}${ribbon(125, 313, 222, 42, p.label, `${id}r`)}</g>
    </svg>`;
  }

  return { svg };
})();
