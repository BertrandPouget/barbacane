/**
 * dice.js — Lancio del dado a schermo, condiviso da desktop e mobile.
 *
 * Quando una carta del giocatore lancia un dado (Estrattore, Granaio, Fucina,
 * Obelisco), il server aggiunge a `recent_events` un evento `die` con un
 * `roll_id` univoco. Qui ogni tiro proprio viene mostrato una volta sola in
 * una finestra (stile delle finestre di gioco) con il nome della carta, il motivo del lancio (il testo della
 * carta) e un dado tridimensionale che rotola e si ferma sul numero uscito.
 * I tiri degli avversari restano solo nella cronaca.
 *
 * Il dado è un cubo a sei facce con i puntini, disegnato su canvas con
 * proiezione ortografica: niente librerie. Lo stile della finestra (classi
 * .dice-*) è nel CSS di ciascun client; i colori del dado sono qui sotto,
 * presi dalla palette delle carte (esagono del Mana, inchiostro, bordo).
 */

const Dice = (() => {
  const COLORS = {
    face:  [236, 168, 44],    // ambra dell'esagono del Mana
    edge:  '#5a3518',         // --hex-border
    ink:   '#3a1d06',         // numeri
    glow:  'rgba(251, 196, 2, 0.55)',
  };
  const ROLL_MS = 2100;       // durata del rotolamento
  const HOLD_MS = 2300;       // permanenza dopo l'esito (salvo clic)
  // Canvas in px CSS. Nel layout occupa solo BOX_W × BOX_H (margini negativi):
  // il resto serve al dado che rimbalza, che può passare sopra il testo.
  const CW = 320, CH = 260, BOX_W = 230, BOX_H = 176;

  // ---------------------------------------------------------------------------
  // Geometria: cubo di semilato A con spigoli e vertici smussati di BEVEL.
  // È un poliedro convesso: 6 facce quadrate (con i puntini), 12 rettangoli
  // sugli spigoli e 8 triangoli sui vertici. Facce opposte che sommano a 7,
  // come in un dado vero.
  // ---------------------------------------------------------------------------

  const A = 0.75, BEVEL = 0.15, B = A - BEVEL;
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => mul(a, 1 / Math.hypot(a[0], a[1], a[2]));
  // Punto con le coordinate date asse per asse: v[i] sull'asse i
  const onAxes = (i, vi, j, vj, k, vk) => { const p = [0, 0, 0]; p[i] = vi; p[j] = vj; p[k] = vk; return p; };

  const FACES = [];      // facce numerate: { pts, n, up, right, center, num }
  const BEVELS = [];     // smussi: { pts, n }
  function makeFace(n, up, num) {
    const right = cross(up, n);
    const center = mul(n, A);
    const corner = (sr, su) => add(center, add(mul(right, sr * B), mul(up, su * B)));
    FACES.push({ pts: [corner(-1, 1), corner(1, 1), corner(1, -1), corner(-1, -1)], n, up, right, center, num });
  }
  makeFace([0, 0, 1], [0, 1, 0], 1);
  makeFace([0, 0, -1], [0, 1, 0], 6);
  makeFace([1, 0, 0], [0, 1, 0], 2);
  makeFace([-1, 0, 0], [0, 1, 0], 5);
  makeFace([0, 1, 0], [0, 0, -1], 3);
  makeFace([0, -1, 0], [0, 0, 1], 4);
  // Spigoli: tra la faccia dell'asse i (segno si) e quella dell'asse j (segno sj)
  for (const [i, j, k] of [[0, 1, 2], [1, 2, 0], [2, 0, 1]]) {
    for (const si of [-1, 1]) for (const sj of [-1, 1]) {
      const p = (a, b, c) => onAxes(i, a, j, b, k, c);
      BEVELS.push({
        pts: [p(si * A, sj * B, B), p(si * A, sj * B, -B), p(si * B, sj * A, -B), p(si * B, sj * A, B)],
        n: norm(onAxes(i, si, j, sj, k, 0)),
      });
    }
  }
  // Vertici
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    BEVELS.push({
      pts: [[sx * A, sy * B, sz * B], [sx * B, sy * A, sz * B], [sx * B, sy * B, sz * A]],
      n: norm([sx, sy, sz]),
    });
  }
  const VERTS = FACES.flatMap(f => f.pts);

  // Puntini di ogni numero, in centesimi di raggio sul piano della faccia
  const P = 32;
  const PIPS = {
    1: [[0, 0]],
    2: [[-P, P], [P, -P]],
    3: [[-P, P], [0, 0], [P, -P]],
    4: [[-P, P], [P, P], [-P, -P], [P, -P]],
    5: [[-P, P], [P, P], [0, 0], [-P, -P], [P, -P]],
    6: [[-P, P], [P, P], [-P, 0], [P, 0], [-P, -P], [P, -P]],
  };

  // Matrici 3×3 come array di righe
  const mmul = (X, Y) => X.map(row => [0, 1, 2].map(j => row[0] * Y[0][j] + row[1] * Y[1][j] + row[2] * Y[2][j]));
  const mvec = (M, v) => [dot(M[0], v), dot(M[1], v), dot(M[2], v)];
  const rotZ = (a) => [[Math.cos(a), -Math.sin(a), 0], [Math.sin(a), Math.cos(a), 0], [0, 0, 1]];
  function rotAxis(axis, a) {
    const [x, y, z] = axis, c = Math.cos(a), s = Math.sin(a), t = 1 - c;
    return [
      [t * x * x + c,     t * x * y - s * z, t * x * z + s * y],
      [t * x * y + s * z, t * y * y + c,     t * y * z - s * x],
      [t * x * z - s * y, t * y * z + s * x, t * z * z + c],
    ];
  }

  // Orientamento finale, visto dall'alto: la faccia del numero verso chi
  // guarda, girata sul tavolo di un angolo `spin` (il dado non si ferma mai
  // perfettamente dritto)
  function restingMatrix(num, spin) {
    const f = FACES.find(x => x.num === num) || FACES[0];
    return mmul(rotZ(spin), [f.right, f.up, f.n]);
  }

  // Inviluppo convesso 2D (monotone chain) della sagoma proiettata
  function hull(points) {
    const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const crossZ = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const half = (list) => {
      const out = [];
      for (const q of list) {
        while (out.length >= 2 && crossZ(out[out.length - 2], out[out.length - 1], q) <= 0) out.pop();
        out.push(q);
      }
      out.pop();
      return out;
    };
    return half(p).concat(half(p.reverse()));
  }

  // Luce dall'alto a sinistra, come per le cornici delle carte
  const LIGHT = norm([-0.45, 0.55, 1]);

  function shade(n) {
    // Opaco: solo luce diffusa, senza riflessi
    const diffuse = Math.max(0, dot(n, LIGHT));
    const k = 0.62 + 0.4 * diffuse;
    const [r, g, b] = COLORS.face.map(c => Math.min(255, Math.round(c * k)));
    return `rgb(${r},${g},${b})`;
  }

  function polygon(ctx, pts, cx, cy, S) {
    ctx.beginPath();
    pts.forEach((p, i) => {
      const x = cx + p[0] * S, y = cy - p[1] * S;
      if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    });
    ctx.closePath();
  }

  function draw(ctx, M, cx, cy, S) {
    ctx.lineJoin = 'round';
    // Smussi, poi facce: il solido è convesso, basta scartare quelle girate
    for (const f of [...BEVELS, ...FACES]) {
      const n = mvec(M, f.n);
      if (n[2] <= 0.001) continue;
      const fill = shade(n);
      polygon(ctx, f.pts.map(p => mvec(M, p)), cx, cy, S);
      ctx.fillStyle = fill;
      ctx.fill();
      // Filo dello stesso colore: chiude le giunture tra le facce
      ctx.lineWidth = 1;
      ctx.strokeStyle = fill;
      ctx.stroke();
      if (!f.num) continue;

      // Puntini: trasformazione affine dal piano della faccia allo schermo
      // (unità in centesimi di raggio)
      const C0 = mvec(M, f.center), RR = mvec(M, f.right), UU = mvec(M, f.up);
      const u = S / 100;
      ctx.save();
      ctx.transform(u * RR[0], -u * RR[1], -u * UU[0], u * UU[1], cx + C0[0] * S, cy - C0[1] * S);
      ctx.globalAlpha = Math.min(1, n[2] * 2.2);
      ctx.fillStyle = COLORS.ink;
      for (const [px, py] of PIPS[f.num]) {
        ctx.beginPath();
        ctx.arc(px, -py, 10, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
    // Contorno della sagoma
    polygon(ctx, hull(VERTS.map(p => mvec(M, p))), cx, cy, S);
    ctx.lineWidth = 2;
    ctx.strokeStyle = COLORS.edge;
    ctx.stroke();
  }

  // ---------------------------------------------------------------------------
  // Animazione
  // ---------------------------------------------------------------------------

  function reducedMotion() {
    return !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function animate(canvas, num, onLand) {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(CW * dpr);
    canvas.height = Math.round(CH * dpr);
    canvas.style.width = CW + 'px';
    canvas.style.height = CH + 'px';
    canvas.style.margin = `${(BOX_H - CH) / 2}px ${(BOX_W - CW) / 2}px`;
    const ctx = canvas.getContext('2d');
    const rest = restingMatrix(num, (Math.random() - 0.5) * 0.5);
    // Capriole su due assi orizzontali perpendicolari (il dado rotola sul
    // tavolo) e un giro attorno alla verticale, ognuno col suo ritmo: l'asse
    // di rotazione cambia mentre il dado rallenta
    const a0 = Math.random() * Math.PI * 2;
    const axisA = [Math.cos(a0), Math.sin(a0), 0], axisB = [-Math.sin(a0), Math.cos(a0), 0];
    const sign = () => (Math.random() < 0.5 ? -1 : 1);
    const turnsA = sign() * (1.3 + Math.random() * 0.6) * Math.PI * 2;
    const turnsB = sign() * (0.7 + Math.random() * 0.5) * Math.PI * 2;
    const turnsZ = sign() * (0.3 + Math.random() * 0.4) * Math.PI * 2;
    const S = BOX_H * 0.4, cx = CW / 2, cy = CH / 2;
    // Entra da un lato o dal basso (mai dall'alto, dove c'è il testo) e scivola al centro
    const ang = Math.random() * Math.PI * 2;
    const driftX = Math.cos(ang) * BOX_W * 0.16, driftY = Math.abs(Math.sin(ang)) * BOX_H * 0.12;
    const start = performance.now();
    let raf = 0, landed = false;

    function frame(now) {
      const t = reducedMotion() ? 1 : Math.min(1, Math.max(0, (now - start) / ROLL_MS));
      const left = (p) => Math.pow(1 - t, p);   // quanto manca a ogni rotazione
      // Rotazioni nel riferimento del tavolo (a sinistra della posa finale)
      const M = mmul(rotAxis([0, 0, 1], turnsZ * left(2.2)),
        mmul(rotAxis(axisB, turnsB * left(2.6)), mmul(rotAxis(axisA, turnsA * left(3)), rest)));
      // Rimbalzi sempre più bassi. Visto dall'alto, il dado in aria si
      // avvicina (più grande) e la sua ombra si stacca in basso a destra.
      const lift = Math.abs(Math.sin(Math.PI * 3.2 * Math.pow(t, 0.75))) * Math.pow(1 - t, 1.6);
      const slide = Math.pow(1 - t, 3);
      const x = cx + driftX * slide, y = cy + driftY * slide;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, CW, CH);
      polygon(ctx, hull(VERTS.map(p => mvec(M, p))), x + 5 + lift * S * 0.35, y + 7 + lift * S * 0.45, S);
      ctx.fillStyle = `rgba(0, 0, 0, ${0.42 - 0.2 * lift})`;
      ctx.fill();
      if (t >= 1) {
        ctx.shadowColor = COLORS.glow;
        ctx.shadowBlur = 22;
      }
      draw(ctx, M, x, y, S * (1 + 0.28 * lift));
      ctx.shadowBlur = 0;

      if (t < 1) {
        raf = requestAnimationFrame(frame);
      } else if (!landed) {
        landed = true;
        onLand();
      }
    }
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }

  // ---------------------------------------------------------------------------
  // Finestra e coda
  // ---------------------------------------------------------------------------

  const OUTCOMES = {
    estrattore: (ev) => ev.triggered ? `Ottieni ${ev.mana_gained > 1 ? ev.mana_gained + ' Mana aggiuntivi' : 'un Mana aggiuntivo'}` : 'Nessun Mana aggiuntivo',
    granaio:    (ev) => ev.triggered ? 'La mano massima aumenta di uno' : 'La mano massima non cambia',
    fucina:     (ev) => ev.extra_action ? "Ottieni un'Azione aggiuntiva" : "Nessuna Azione aggiuntiva",
    obelisco:   (ev) => ev.returned ? 'La Magia torna nella tua mano' : 'La Magia va negli scarti',
  };
  const SUCCESS = {
    estrattore: (ev) => ev.triggered,
    granaio:    (ev) => ev.triggered,
    fucina:     (ev) => ev.extra_action,
    obelisco:   (ev) => ev.returned,
  };

  const seen = new Set();
  let queue = [];
  let root = null, current = null;
  let idleCallbacks = [];

  function build() {
    if (root) return;
    root = document.createElement('div');
    root.className = 'dice-overlay';
    root.hidden = true;
    root.innerHTML = `
      <div class="dice-panel menu-frame frame-solid" role="dialog" aria-live="polite">
        <div class="dice-title"></div>
        <div class="dice-reason"></div>
        <canvas class="dice-canvas" aria-hidden="true"></canvas>
        <div class="dice-result"><span class="dice-num"></span><span class="dice-outcome"></span></div>
      </div>`;
    root.addEventListener('click', () => close());
    document.body.appendChild(root);
  }

  function reasonText(ev, def) {
    if (!def) return 'Lancio di un dado.';
    // L'Obelisco completato tira con la soglia ridotta: vale il testo da completato
    if (ev.card === 'obelisco' && ev.threshold === 4 && def.complete_effect) return def.complete_effect;
    return def.base_effect || '';
  }

  function open(item) {
    build();
    const { ev, def } = item;
    const ok = (SUCCESS[ev.card] || ((e) => e.roll >= 4))(ev);
    const outcome = (OUTCOMES[ev.card] || (() => ''))(ev);
    root.querySelector('.dice-title').textContent = def ? def.name : ev.card;
    root.querySelector('.dice-reason').textContent = reasonText(ev, def);
    const result = root.querySelector('.dice-result');
    result.classList.remove('shown', 'ok', 'ko');
    result.querySelector('.dice-num').textContent = ev.roll;
    result.querySelector('.dice-outcome').textContent = outcome;
    root.hidden = false;

    const state = { timer: 0, stop: null };
    current = state;
    state.stop = animate(root.querySelector('.dice-canvas'), ev.roll, () => {
      if (current !== state) return;
      result.classList.add('shown', ok ? 'ok' : 'ko');
      state.timer = setTimeout(close, HOLD_MS);
    });
  }

  function close() {
    if (!current) return;
    clearTimeout(current.timer);
    if (current.stop) current.stop();
    current = null;
    root.hidden = true;
    if (queue.length) setTimeout(() => { if (!current && queue.length) open(queue.shift()); }, 180);
    else runIdle();
  }

  function runIdle() {
    const cbs = idleCallbacks;
    idleCallbacks = [];
    cbs.forEach(fn => fn());
  }

  /** Esegue `fn` quando non ci sono più dadi da mostrare (subito se nessuno). */
  function afterRolls(fn) {
    if (current || queue.length) idleCallbacks.push(fn);
    else fn();
  }

  /** Mostra i tiri di dado del giocatore arrivati con questo stato. `delay`
   *  lascia finire prima il banner del cambio turno; `silent` segna i tiri
   *  come visti senza mostrarli (ingresso in partita, riconnessione: sono
   *  tiri già avvenuti). */
  function fromState(state, myPlayerId, cardDefs, opts = {}) {
    const rolls = (state.recent_events || []).filter(ev => ev.type === 'die' && ev.roll_id);
    const mine = rolls.filter(ev => !seen.has(ev.roll_id) && ev.player_id === myPlayerId);
    rolls.forEach(ev => seen.add(ev.roll_id));
    if (opts.silent || !mine.length) return;
    queue.push(...mine.map(ev => ({ ev, def: cardDefs && cardDefs[ev.card] })));
    if (current) return;
    setTimeout(() => { if (!current && queue.length) open(queue.shift()); }, opts.delay || 0);
  }

  return { fromState, afterRolls };
})();
