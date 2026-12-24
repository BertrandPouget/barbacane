/**
 * Il disegno della mappa della campagna, comune ai due client: un'isola divisa in
 * territori, a penna e acquerello. Qui c'è solo la geografia (mare, coste, confini,
 * paesaggio, sentiero); medaglioni e nastri li mette campaign.js, nelle stesse unità.
 *
 * Due versioni: `wide` (desktop, i territori girano a spirale intorno al Barbacane) e
 * `tall` (telefono, uno sotto l'altro). Il posto di ogni tappa è in campaign.json (`at`);
 * un territorio nuovo va aggiunto a `regions`, `ribbons` e `marks` di entrambe.
 * Tutto è generato da semi fissi: la mappa è sempre la stessa.
 */
const CampaignMap = (() => {
  const GEO = {
    wide: {
      size: [1200, 880],
      points: {
        A: [58, 700], B: [44, 478], C: [70, 206], D: [226, 74], E: [482, 86], F: [716, 46], G: [944, 74], H: [1128, 196],
        I: [1160, 430], J: [1130, 690], K: [964, 824], L: [716, 808], M: [462, 846], N: [204, 850],
        P: [392, 456], Q: [506, 352], R: [806, 380], T: [448, 640],
      },
      coast: 'ABCDEFGHIJKLMN',
      regions: { confini: 'ABPTMN', bosco: 'BCDEQP', officine: 'EFGHRQ', scuole: 'HIJKLR', barbacane: 'PQRLMT' },
      ribbons: { confini: [318, 506], bosco: [330, 122], officine: [880, 112], scuole: [930, 436], barbacane: [640, 392] },
      marks: { confini: [398, 806, 0.9], bosco: [338, 440, 0.95], officine: [1010, 196, 1], scuole: [1092, 704, 0.85], barbacane: [480, 576, 1.3] },
      sea: { compass: [1120, 806, 1], ship: [84, 60, 1], serpent: [1122, 74, 1] },
      scale: 1,
    },
    tall: {
      size: [400, 1836],
      points: {
        A: [22, 52], a: [120, 30], b: [286, 34], B: [378, 58], C: [390, 210], D: [376, 384], E: [388, 560], F: [374, 714], G: [390, 880], H: [376, 1046],
        I: [388, 1210], J: [374, 1382], K: [388, 1560], L: [366, 1784], l: [204, 1808], M: [36, 1790], N: [12, 1560], O: [26, 1382], P: [10, 1210],
        Q: [24, 1046], R: [12, 880], S: [26, 714], T: [12, 560], U: [24, 384], V: [10, 210],
      },
      coast: 'AabBCDEFGHIJKLlMNOPQRSTUV',
      regions: { confini: 'AabBCDUV', bosco: 'UDEFST', officine: 'SFGHQR', scuole: 'QHIJOP', barbacane: 'OJKLlMN' },
      ribbons: { confini: [200, 78], bosco: [200, 418], officine: [200, 748], scuole: [200, 1080], barbacane: [200, 1416] },
      marks: { confini: [344, 352, 0.62], bosco: [70, 672, 0.72], officine: [330, 1010, 0.68], scuole: [352, 1330, 0.62], barbacane: [214, 1786, 0.95] },
      sea: {},
      scale: 0.72,
    },
  };

  // ── Numeri a caso, ma sempre gli stessi ──────────────────────────────────

  function random(seed) {
    let s = [...seed].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const f1 = n => Math.round(n * 10) / 10;

  /** Linea frastagliata tra due punti. Il seme è la coppia: due territori vicini
      disegnano lo stesso confine, nei due versi. */
  function edge(geo, a, b, rough) {
    const [from, to] = a < b ? [a, b] : [b, a];
    const rnd = random(from + to + geo.size[0]);
    let line = [geo.points[from], geo.points[to]];
    for (let step = Math.hypot(line[1][0] - line[0][0], line[1][1] - line[0][1]); step > 15 * geo.scale; step /= 2) {
      line = line.flatMap((p, i) => {
        const q = line[i + 1];
        if (!q) return [p];
        const shift = (rnd() - 0.5) * rough * 2;
        return [p, [(p[0] + q[0]) / 2 - (q[1] - p[1]) * shift, (p[1] + q[1]) / 2 + (q[0] - p[0]) * shift]];
      });
    }
    return a < b ? line : line.reverse();
  }

  function outline(geo, names) {
    const onCoast = (a, b) => geo.coast.includes(a + b) || geo.coast.includes(b + a) || (geo.coast[0] + geo.coast.at(-1)).includes(a) && (geo.coast[0] + geo.coast.at(-1)).includes(b);
    return [...names].flatMap((a, i) => {
      const b = names[(i + 1) % names.length];
      return edge(geo, a, b, onCoast(a, b) ? 0.17 : 0.09).slice(0, -1);
    });
  }

  const toPath = (pts, close = true) => `M${pts.map(p => `${f1(p[0])} ${f1(p[1])}`).join('L')}${close ? 'Z' : ''}`;

  function inside(poly, x, y) {
    let hit = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) hit = !hit;
    }
    return hit;
  }

  // ── Disegni a penna (base in 0,0; `c` = tinta del territorio, `p` = carta) ──

  const g = (x, y, s, body) => `<g transform="translate(${f1(x)} ${f1(y)}) scale(${f1(s * 10) / 10})">${body}</g>`;
  const tinted = d => `<path class="c" d="${d}"/>`, paper = d => `<path class="p" d="${d}"/>`, line = d => `<path class="n" d="${d}"/>`;

  const DRAW = {
    pine: () => tinted('M0 -38L-9 -22h4L-13 -5h26L5 -22h4Z') + line('M0 -5v6M2 -26l4 5M3 -14l6 6'),
    oak: () => tinted('M-3 -10C-15 -8 -17 -20 -9 -23C-8 -33 6 -35 9 -26C18 -24 16 -9 4 -10Z') + line('M0 0V-11M3 -27q6 2 5 8M-2 0h6'),
    grass: () => line('M-6 0q0 -5 -3 -8M-2 0q0 -7 1 -10M3 0q1 -5 5 -8'),
    hill: () => tinted('M-26 0C-16 -20 12 -24 28 0Z') + line('M10 -13q7 3 10 9M3 -14q8 4 11 12'),
    field: () => line('M-14 0L-8 -9M-7 0l6 -9M0 0l6 -9M7 0l6 -9'),
    stone: () => paper('M-6 0L-5 -13Q0 -18 5 -13L6 0Z') + line('M-2 -9h4M-2 -6h4'),
    mountain: () => paper('M-32 0L-12 -34L-5 -24L9 -48L34 0Z') + tinted('M9 -48L34 0H12L17 -14L8 -22Z') + line('M-12 -34l3 12l-6 8M-24 -8l6 -10'),
    peak: () => paper('M-20 0L0 -32L20 0Z') + tinted('M0 -32L20 0H6L8 -10L1 -16Z'),
    house: () => paper('M-12 0V-11L0 -20L12 -11V0Z') + tinted('M-15 -10L0 -22L15 -10L12 -8L0 -17L-12 -8Z') + line('M-3 0v-7h6v7M8 -16v-8h4v11M10 -27q5 -3 1 -7q-3 -4 3 -7'),
    tower: () => paper('M-7 0V-26H7V0Z') + tinted('M-11 -26L0 -46L11 -26Z') + line('M-2 -14v-5h4v5zM0 -46v-6l6 2l-6 2'),
    crystal: () => tinted('M-6 0L-8 -12L-3 -20L1 -11L0 0Z') + paper('M1 0L2 -9L7 -13L9 -5L7 0Z'),
    pond: () => tinted('M-16 0C-14 -9 10 -10 16 -2C18 6 -14 8 -16 0Z') + line('M-7 -1h7M0 2h8'),
    tent: () => paper('M-14 0L0 -20L14 0Z') + tinted('M0 -20L14 0H4Z') + line('M0 -20v-7l7 2.500l-7 2.500'),
    wall: () => paper('M-20 0V-13h6v4h5v-4h6v4h6v-4h6v4h5v-4h6V0Z') + line('M-14 -4h7M0 -4h7M-7 -1.500h7'),
    wave: () => line('M-14 0q4.500 -6 9 0t9 0t9 0'),

    // Punti di riferimento, uno per territorio
    confini: () => paper('M-34 0L-32 -26Q-24 -36 -16 -26L-14 0Z') + line('M-28 -20h8M-28 -14h8') + line('M14 0V-58') + paper('M14 -54H40L48 -47L40 -40H14Z')
      + tinted('M14 -36H-6L-13 -30L-6 -24H14Z') + line('M20 -47h14M-2 -30h10M6 0q8 -5 16 0'),
    bosco: () => paper('M-9 0C-4 -14 -5 -26 -8 -36H9C5 -24 6 -12 13 0Z') + tinted('M-8 -34C-36 -28 -44 -52 -26 -60C-30 -80 -4 -90 6 -76C24 -88 44 -68 32 -56C46 -44 28 -26 9 -34C4 -28 -4 -28 -8 -34Z')
      + line('M-18 -48q8 6 14 0M6 -62q8 5 14 -2M-14 -66q6 4 10 0M0 -22v12M-9 0q-8 0 -12 4M13 0q8 0 12 4'),
    officine: () => paper('M-40 0V-30L-14 -48L12 -30V0Z') + tinted('M-46 -28L-14 -52L18 -28L12 -24L-14 -43L-40 -24Z') + paper('M-34 -40V-62h11v14Z') + line('M-20 0v-17h13v17M-28 -66q9 -5 2 -12q-7 -8 5 -13')
      + tinted('M20 -20H56q-3 8 -15 9l3 6h6v5H28v-5h6l3 -6Q24 -12 20 -20Z'),
    scuole: () => paper('M-40 0V-34h16V0ZM-10 0V-52H10V0ZM24 0V-30H40V0Z') + tinted('M-45 -34L-32 -56L-19 -34ZM-15 -52L0 -80L15 -52ZM19 -30L32 -52L45 -30Z')
      + line('M-32 -56q-5 -6 0 -13q5 7 0 13M0 -80v-10M-5 -85h10M32 -52q-5 -5 0 -11q5 6 0 11M-3 -30v-8h6v8zM-34 -16v-6h4v6zM30 -14v-6h4v6z'),
    barbacane: () => paper('M-26 0V-32h7v6h7v-6h8v6h8v-6h8v6h7v-6h7V0Z') + paper('M-50 0V-46h7v7h6v-7h6v7h6v-7h7V0ZM18 0V-46h7v7h6v-7h6v7h6v-7h7V0Z')
      + tinted('M-7 0V-13Q0 -21 7 -13V0Z') + tinted('M-34 -46V-66L-18 -60L-34 -54ZM34 -46V-66L50 -60L34 -54Z') + line('M-40 -22v-7h5v7zM30 -22v-7h5v7zM-20 -18h8M10 -14h8M-22 -8h7'),

    compass: () => `<circle class="n" r="34"/><circle class="n" r="29"/>` + paper('M0 -46L7 -7L46 0L7 7L0 46L-7 7L-46 0L-7 -7Z') + tinted('M0 -46L7 -7L0 0ZM46 0L7 7L0 0ZM0 46L-7 7L0 0ZM-46 0L-7 -7L0 0Z') + line('M16 -16L22 -22M16 16l6 6M-16 16l-6 6M-16 -16l-6 -6'),
    ship: () => paper('M-26 0H28L18 14H-16Z') + line('M0 0V-44M-20 5h40') + paper('M3 -40Q26 -26 3 -6ZM-3 -34Q-20 -22 -3 -8Z') + tinted('M0 -44L-13 -40L0 -36Z') + line('M-36 18q6 -6 12 0t12 0t12 0t12 0t12 0'),
    serpent: () => tinted('M-40 10C-40 -14 -18 -14 -18 10ZM-8 10C-8 -10 10 -10 10 10ZM20 10C18 -10 22 -26 36 -26C50 -26 50 -14 40 -14C32 -14 32 -4 33 10Z') + line('M36 -20h.5M-52 14q6 -5 12 0t12 0t12 0t12 0t12 0t12 0t12 0t12 0'),
  };

  // Cosa cresce in ogni territorio: [disegno, quanto spesso, spazio che occupa]
  const FLORA = {
    confini: [['hill', 5, 30], ['field', 4, 20], ['grass', 7, 14], ['stone', 3, 14], ['oak', 2, 18], ['house', 1, 24]],
    bosco: [['pine', 16, 15], ['oak', 7, 17], ['grass', 2, 12]],
    officine: [['mountain', 7, 34], ['peak', 5, 22], ['house', 3, 22], ['grass', 1, 12]],
    scuole: [['tower', 2, 26], ['crystal', 5, 15], ['pond', 3, 24], ['oak', 4, 18], ['grass', 4, 12]],
    barbacane: [['wall', 5, 26], ['tent', 5, 20], ['stone', 2, 13], ['grass', 5, 13], ['oak', 1, 18]],
  };

  // ── Sentiero ─────────────────────────────────────────────────────────────

  /** Curve tra le tappe della strada, morbide anche nelle svolte (Catmull-Rom). */
  function curves(spots) {
    return spots.slice(1).map((b, i) => {
      const a = spots[i], before = spots[i - 1] || a, after = spots[i + 2] || b;
      return [a, [a[0] + (b[0] - before[0]) / 5, a[1] + (b[1] - before[1]) / 5], [b[0] - (after[0] - a[0]) / 5, b[1] - (after[1] - a[1]) / 5], b];
    });
  }
  /** Una deviazione si stacca di lato, con una piccola gobba. */
  function detour(a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    return [a, [a[0] + dx * 0.3 - dy * 0.18, a[1] + dy * 0.3 + dx * 0.18], [a[0] + dx * 0.7 - dy * 0.18, a[1] + dy * 0.7 + dx * 0.18], b];
  }
  const pointOn = ([a, b, c, d], t) => [0, 1].map(k => (1 - t) ** 3 * a[k] + 3 * (1 - t) ** 2 * t * b[k] + 3 * (1 - t) * t * t * c[k] + t ** 3 * d[k]);
  const curvePath = ([a, b, c, d]) => `M${a.map(f1)}C${b.map(f1)} ${c.map(f1)} ${d.map(f1)}`;

  /**
   * La mappa pronta: {size, ribbons, svg}. `stages` in ordine di strada; `before(stage)`
   * dà la tappa che la apre, `open(stage)` se è raggiungibile, `reached(id)` se il
   * territorio è già stato toccato (gli altri restano in bianco e nero, ancora da esplorare).
   */
  function build(kind, { stages, before, open, reached }) {
    const geo = GEO[kind], [w, h] = geo.size, k = geo.scale;
    const land = outline(geo, geo.coast), coast = toPath(land);
    const spot = s => s.at[kind];
    const byId = id => stages.find(s => s.id === id);

    const road = stages.filter(s => !s.side), sides = stages.filter(s => s.side);
    const ways = [
      ...curves(road.map(spot)).map((c, i) => ({ c, open: open(road[i + 1]), side: false })),
      ...sides.map(s => ({ c: detour(spot(byId(before(s))), spot(s)), open: open(s), side: true })),
    ];

    // Spazi da lasciare liberi: medaglioni coi loro nomi, nastri, sentiero, punti di riferimento
    const busy = [];
    stages.forEach(s => {
      const [x, y] = spot(s), many = s.foes.length > 1 ? 1.35 : 1;
      busy.push([x - 56 * k * many, y - 52 * k, x + 56 * k * many, y + 52 * k], [x - 66 * k, y + 30 * k, x + 66 * k, y + 104 * k]);
    });
    Object.values(geo.ribbons).forEach(([x, y]) => busy.push([x - 122 * Math.max(k, 0.8), y - 30, x + 122 * Math.max(k, 0.8), y + 34]));
    ways.forEach(({ c }) => { for (let t = 0; t <= 1; t += 0.06) { const [x, y] = pointOn(c, t); busy.push([x - 13, y - 8, x + 13, y + 14]); } });

    const paint = Object.entries(geo.regions).map(([id, names]) => {
      const poly = outline(geo, names), seen = reached(id), rnd = random(`${id}${kind}`);
      const xs = poly.map(p => p[0]), ys = poly.map(p => p[1]);
      const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      const mark = geo.marks[id], things = [{ x: mark[0], y: mark[1], r: 46 * mark[2], svg: g(mark[0], mark[1], mark[2], DRAW[id]()) }];
      const flora = FLORA[id].flatMap(([name, often, room]) => Array(often).fill([name, room]));
      for (let tries = 0; tries < 900; tries++) {
        const x = x0 + rnd() * (x1 - x0), y = y0 + rnd() * (y1 - y0), [name, room] = flora[Math.floor(rnd() * flora.length)];
        const r = room * k, up = r * 1.5;
        if (![[x - r, y], [x + r, y], [x, y + 9], [x, y - up]].every(([px, py]) => inside(poly, px, py))) continue;
        if (busy.some(([a, b, c, d]) => x + r * 0.8 > a && x - r * 0.8 < c && y + 3 > b && y - up < d)) continue;
        if (things.some(o => Math.hypot(o.x - x, (o.y - y) * 1.5) < (o.r + r) * 0.8)) continue;
        things.push({ x, y, r, svg: g(x, y, k * (0.9 + rnd() * 0.3), DRAW[name]()) });
      }
      things.sort((a, b) => a.y - b.y);
      const d = toPath(poly);
      return `<clipPath id="cm-${id}"><path d="${d}"/></clipPath><g class="cm-region tint-${id}${seen ? '' : ' far'}">`
        + `<path class="wash" d="${d}"/><path class="rim" d="${d}" clip-path="url(#cm-${id})"/><path class="border" d="${d}"/><g class="flora">${things.map(o => o.svg).join('')}</g></g>`;
    }).join('');

    // Onde e abitanti del mare, lontano dalla costa
    const rnd = random(`mare${kind}`), sea = Object.entries(geo.sea).map(([name, [x, y, s]]) => ({ x, y, r: 62, svg: g(x, y, s, DRAW[name]()) }));
    for (let tries = 0; tries < 500 && sea.length < 34; tries++) {
      const x = rnd() * w, y = rnd() * h, r = 26 * k;
      if ([[0, 0], [-r, 0], [r, 0], [0, -r], [0, r]].some(([dx, dy]) => inside(land, x + dx, y + dy)) || sea.some(o => Math.hypot(o.x - x, o.y - y) < o.r + r)) continue;
      sea.push({ x, y, r, svg: g(x, y, k, DRAW.wave()) });
    }

    const svg = `<svg viewBox="0 0 ${w} ${h}" aria-hidden="true"><clipPath id="cm-sea"><path clip-rule="evenodd" d="M0 0H${w}V${h}H0Z${coast}"/></clipPath>`
      + `<g clip-path="url(#cm-sea)"><path class="sea" d="M0 0H${w}V${h}H0Z"/>${[64, 42, 22].map(n => `<path class="shore" d="${coast}" stroke-width="${n * k}"/>`).join('')}<g class="flora sea-ink">${sea.map(o => o.svg).join('')}</g></g>`
      + `${paint}<path class="coast" d="${coast}"/>`
      + ways.map(({ c, open: yes, side }) => `<path class="way${yes ? ' walked' : ''}${side ? ' side' : ''}" d="${curvePath(c)}"/>`).join('')
      + '</svg>';
    return { size: geo.size, ribbons: geo.ribbons, svg };
  }

  return { build };
})();
