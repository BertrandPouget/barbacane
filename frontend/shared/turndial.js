/* Barbacane — Segnaturno (comune ai due client)
 *
 * All'inizio di ogni turno di gioco (un giro di tutti i giocatori) compare al
 * centro dello schermo il segnaturno: un decagono, un lato per turno (1…9 e
 * 10+) con il Mana di quel turno, e una spada che avanza di uno spicchio e lo
 * illumina. È la versione a schermo del segnaturno da tavolo: stessa cornice a
 * facce, stesso muro, stesse gemme.
 *
 * TurnDial.play(turn, onDone): mostra l'avanzamento verso `turn` e poi chiama
 * onDone. Dal turno 11 in poi la spada resta ferma su «10+» e si riaccende
 * solo lo spicchio, come al primo turno sull'1.
 */
const TurnDial = (() => {
  const N = 10;
  const TURNS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10+'];
  const MANA = [1, 1, 2, 2, 3, 3, 4, 4, 4, 5];       // come mana_for_turn (engine/models.py)
  const W = 1400, C = W / 2;
  const LINE = '#4a2c15', INK = '#2e1a0c', FRAME = '#76391f';
  const STEP = 360 / N, HALF = STEP / 2;
  // Tempi (ms): comparsa, partenza della spada, sua corsa, luce, uscita
  const T_MOVE = 450, MOVE = 750, T_LIGHT = 1150, T_OUT = 2350, OUT = 350;
  const DURATION = T_OUT + OUT;

  const LIGHT = (() => { const x = -.55, y = -.83, l = Math.hypot(x, y); return [x / l, y / l]; })();
  function facet(out) {
    const lit = out[0] * LIGHT[0] + out[1] * LIGHT[1];
    return lit >= 0 ? `rgba(255,226,186,${(.03 + .17 * lit).toFixed(3)})` : `rgba(14,4,0,${(.06 + .26 * -lit).toFixed(3)})`;
  }
  const rad = d => d * Math.PI / 180;
  const pol = (r, deg) => [C + r * Math.cos(rad(deg)), C + r * Math.sin(rad(deg))];
  const pts = P => P.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
  const secAngle = k => -90 + STEP * k;          // asse dello spicchio k (turno 1 in alto, senso orario)
  const vtxAngle = k => secAngle(k) + HALF;      // vertice tra lo spicchio k e il k+1
  const ring = f => [...Array(N)].map((_, k) => f(k));

  // Grana come nel campo mobile (immagine, non feTurbulence: vedi CLAUDE.md)
  const grain = (id, P) => `<clipPath id="${id}"><polygon points="${pts(P)}"/></clipPath>
    <rect x="0" y="0" width="${W}" height="${W}" fill="url(#td-grain)" clip-path="url(#${id})"/>`;

  // Decagono a facce: un trapezio per lato, tinto secondo la luce
  function faceted(R0, T, id) {
    const Ri = R0 - T / Math.cos(rad(HALF));
    const V = k => pol(R0, vtxAngle(k)), U = k => pol(Ri, vtxAngle(k));
    let s = `<polygon points="${pts(ring(V))}" fill="${FRAME}"/>${grain(id, ring(V))}
      <g stroke="${LINE}" stroke-opacity=".5" stroke-width="1.5">`;
    for (let k = 0; k < N; k++) {
      const a = rad(secAngle(k + 1));
      s += `<polygon points="${pts([V(k), V(k + 1), U(k + 1), U(k)])}" fill="${facet([Math.cos(a), Math.sin(a)])}"/>`;
    }
    return { svg: s + '</g>', Ri, V, U };
  }

  // Spada lungo +x (punta sul turno), perno sulla guardia; shadow = ombra netta
  function sword(shadow) {
    const TIP = 296, SH = 246, BW = 26, GW = 22, GH = 76, GE = -104, GR = 14, PM = 24;
    const blade = [[0, -BW], [SH, -BW], [TIP, 0], [SH, BW], [0, BW]];
    const guard = [[-GW / 2, -GH], [GW / 2, -GH + 8], [GW / 2, GH - 8], [-GW / 2, GH]];
    const grip = [[GE, -GR], [0, -GR], [0, GR], [GE, GR]];
    const px = GE - PM * .7;
    const pommel = [[px - PM, 0], [px - PM * .5, -PM * .87], [px + PM * .5, -PM * .87], [px + PM, 0], [px + PM * .5, PM * .87], [px - PM * .5, PM * .87]];
    if (shadow) {
      return `<g fill="rgba(14,4,0,.38)"><polygon points="${pts(blade)}"/><polygon points="${pts(guard)}"/>
        <polygon points="${pts(grip)}"/><polygon points="${pts(pommel)}"/></g>`;
    }
    // Le facce non seguono la rotazione: metà alta chiara, metà bassa scura
    const up = facet([0, -1]), dn = facet([0, 1]);
    return `<g stroke-linejoin="miter">
      <polygon points="${pts(grip)}" fill="#3a2110" stroke="${LINE}" stroke-width="3"/>
      ${[-88, -66, -44, -22].map(x => `<line x1="${x}" y1="${-GR}" x2="${x + 12}" y2="${GR}" stroke="#5c3a1e" stroke-width="3"/>`).join('')}
      <polygon points="${pts(pommel)}" fill="#7a0000"/>
      <polygon points="${pts(pommel.slice(0, 4))}" fill="${up}"/><polygon points="${pts([...pommel.slice(3), pommel[0]])}" fill="${dn}"/>
      <polygon points="${pts(pommel)}" fill="none" stroke="${LINE}" stroke-width="3"/>
      <polygon points="${pts(blade)}" fill="#f4dea0"/>
      <polygon points="${pts([[0, -BW], [SH, -BW], [TIP, 0], [0, 0]])}" fill="${up}"/>
      <polygon points="${pts([[0, 0], [TIP, 0], [SH, BW], [0, BW]])}" fill="${dn}"/>
      <line x1="0" y1="0" x2="${TIP - 6}" y2="0" stroke="${LINE}" stroke-opacity=".6" stroke-width="2"/>
      <polygon points="${pts(blade)}" fill="none" stroke="${LINE}" stroke-width="3.5"/>
      <polygon points="${pts(guard)}" fill="#f4dea0"/>
      <polygon points="${pts([guard[0], guard[1], [GW / 2, 0], [-GW / 2, 0]])}" fill="${up}"/>
      <polygon points="${pts([[-GW / 2, 0], [GW / 2, 0], guard[2], guard[3]])}" fill="${dn}"/>
      <polygon points="${pts(guard)}" fill="none" stroke="${LINE}" stroke-width="3"/>
    </g>`;
  }

  function build() {
    const R0 = 660, T = 50, HUB = 118;
    const outer = faceted(R0, T, 'td-c-out');
    const Ri = outer.Ri, U = outer.U, inner = ring(U);
    const apo = Ri * Math.cos(rad(HALF));
    const wallH = 2 * Ri * 1.5;

    let s = `<svg viewBox="0 0 ${W} ${W}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <pattern id="td-grain" patternUnits="userSpaceOnUse" width="384" height="384">
          <image href="/assets/images/ui/grain.png" width="384" height="384"/></pattern>
        <clipPath id="td-face"><polygon points="${pts(inner)}"/></clipPath>
      </defs>
      ${outer.svg}
      <g clip-path="url(#td-face)">
        <image href="/assets/images/ui/wall.webp" x="${C - Ri}" y="${C - wallH / 2}" width="${2 * Ri}" height="${wallH}" preserveAspectRatio="xMidYMid slice"/>
        ${ring(k => `<polygon class="td-light" data-k="${k}" points="${pts([[C, C], pol(Ri + 2, vtxAngle(k - 1)), pol(Ri + 2, vtxAngle(k))])}"/>`).join('')}
      </g>`;

    // Divisori, filo interno ed esterno
    for (let k = 0; k < N; k++) {
      const a = vtxAngle(k), f = pol(Ri - 10, a), t = pol(HUB + 6, a);
      s += `<line x1="${f[0]}" y1="${f[1]}" x2="${t[0]}" y2="${t[1]}" stroke="${LINE}" stroke-width="3.5"/>`;
    }
    s += `<polygon points="${pts(inner)}" fill="none" stroke="${LINE}" stroke-width="3"/>
      <polygon points="${pts(ring(outer.V))}" fill="none" stroke="${LINE}" stroke-width="3" stroke-linejoin="round"/>`;

    // Punte della cornice verso il centro, sui vertici interni
    const SB = 40, ST = 62, E = 6;
    for (let k = 0; k < N; k++) {
      const a = vtxAngle(k), K = U(k), K6 = pol(Ri + E, a);
      const along = (Q, d) => { const dx = Q[0] - K[0], dy = Q[1] - K[1], l = Math.hypot(dx, dy); return [K[0] + dx / l * d, K[1] + dy / l * d]; };
      const A = along(U((k + N - 1) % N), SB), B = along(U((k + 1) % N), SB), P = pol(Ri - ST, a);
      const oA = [Math.cos(rad(secAngle(k))), Math.sin(rad(secAngle(k)))];
      const oB = [Math.cos(rad(secAngle(k + 1))), Math.sin(rad(secAngle(k + 1)))];
      const shape = [K6, A, P, B];
      s += `<polygon points="${pts(shape)}" fill="${FRAME}"/>${grain('td-sp' + k, shape)}
        <polygon points="${pts([K6, A, P])}" fill="${facet(oA)}"/><polygon points="${pts([K6, P, B])}" fill="${facet(oB)}"/>
        <polyline points="${pts([K6, P])}" fill="none" stroke="${LINE}" stroke-opacity=".75" stroke-width="1.5"/>
        <polyline points="${pts([A, P, B])}" fill="none" stroke="${LINE}" stroke-width="3" stroke-miterlimit="6"/>`;
    }

    // Spicchi: numero del turno e gemma del Mana
    const R_NUM = apo - 90, R_GEM = apo - 222, GEM = 112, K8 = 1 / (2 + Math.SQRT2);
    const oct = [[K8, 0], [1 - K8, 0], [1, K8], [1, 1 - K8], [1 - K8, 1], [K8, 1], [0, 1 - K8], [0, K8]];
    for (let k = 0; k < N; k++) {
      const n = pol(R_NUM, secAngle(k)), m = pol(R_GEM, secAngle(k)), big = TURNS[k].length > 1;
      s += `<text x="${n[0].toFixed(1)}" y="${n[1].toFixed(1)}" text-anchor="middle" dominant-baseline="central"
          font-family="Caudex, Georgia, serif" font-weight="700" font-size="${big ? 104 : 128}" letter-spacing="${big ? -4 : 0}"
          fill="${INK}" stroke="${INK}" stroke-width="2">${TURNS[k]}</text>
        <image href="/assets/images/ui/gem-mana.png" x="${m[0] - GEM / 2}" y="${m[1] - GEM / 2}" width="${GEM}" height="${GEM}"/>
        <polygon points="${pts(oct.map(([x, y]) => [m[0] + (x - .5) * GEM, m[1] + (y - .5) * GEM]))}" fill="none" stroke="${LINE}" stroke-width="3.5"/>
        <text x="${m[0].toFixed(1)}" y="${(m[1] + 3).toFixed(1)}" text-anchor="middle" dominant-baseline="central"
          font-family="Caudex, Georgia, serif" font-weight="700" font-size="68" fill="#5a2d06" stroke="#5a2d06" stroke-width="1.5">${MANA[k]}</text>`;
    }

    // Mozzo, spada (con la sua ombra) e ribattino
    const hub = faceted(HUB, 26, 'td-c-hub');
    s += `<polygon points="${pts(ring(hub.V))}" fill="rgba(14,4,0,.35)" transform="translate(5 8)"/>
      ${hub.svg}
      <polygon points="${pts(ring(hub.U))}" fill="#5c3a1e" stroke="${LINE}" stroke-width="3"/>
      <polygon points="${pts(ring(hub.V))}" fill="none" stroke="${LINE}" stroke-width="3" stroke-linejoin="round"/>
      <g transform="translate(9 13)"><g class="td-sword">${sword(true)}</g></g>
      <g class="td-sword">${sword(false)}</g>
      <circle cx="${C}" cy="${C}" r="17" fill="#3a2110" stroke="${LINE}" stroke-width="3"/>
      <circle cx="${C - 4}" cy="${C - 5}" r="7" fill="rgba(255,226,186,.22)"/>
    </svg>`;
    return s;
  }

  let el = null, timers = [];

  function _ensure() {
    if (el) return el;
    el = document.createElement('div');
    el.id = 'turn-dial';
    el.hidden = true;
    el.innerHTML = `<div class="td-dial">${build()}</div>`;
    document.body.appendChild(el);
    return el;
  }

  // Posa la spada su un angolo (le due copie: spada e ombra). La spada è
  // disegnata con il perno nell'origine: la si porta al centro e la si ruota.
  function _aim(angle, animate) {
    el.querySelectorAll('.td-sword').forEach(g => {
      g.style.transition = animate ? `transform ${MOVE}ms cubic-bezier(.3,1.35,.5,1)` : 'none';
      g.style.transform = `translate(${C}px, ${C}px) rotate(${angle}deg)`;
    });
  }

  function play(turn, onDone) {
    const done = typeof onDone === 'function' ? onDone : () => {};
    if (!turn) { done(); return; }
    _ensure();
    timers.forEach(clearTimeout);
    timers = [];
    const k = Math.min(turn, N) - 1;
    const still = turn === 1 || turn > N;   // la spada non si muove: già sullo spicchio
    el.querySelectorAll('.td-light').forEach(p => p.classList.remove('on'));
    el.classList.remove('leaving');
    // Al primo turno (sull'1) e dopo il decimo (su «10+») la spada è già al
    // suo posto: si accende solo lo spicchio
    _aim(secAngle(still ? k : k - 1), false);
    el.hidden = false;
    void el.offsetWidth;   // riparte l'animazione di comparsa
    el.classList.add('shown');
    const at = (ms, fn) => timers.push(setTimeout(fn, ms));
    if (!still) at(T_MOVE, () => _aim(secAngle(k), true));
    at(T_LIGHT, () => { const p = el.querySelector(`.td-light[data-k="${k}"]`); if (p) p.classList.add('on'); });
    at(T_OUT, () => el.classList.add('leaving'));
    at(DURATION, () => { el.hidden = true; el.classList.remove('shown', 'leaving'); done(); });
  }

  /** Durata dell'animazione per `turn` (0 se non compare). */
  function duration(turn) { return turn ? DURATION : 0; }

  return { play, duration };
})();
