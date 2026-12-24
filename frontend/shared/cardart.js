/**
 * cardart.js — Minicarte e anteprime, condivise dai client desktop e mobile.
 *
 * - Minicarta: la versione delle carte piccole (mano e campo), disegnata qui in
 *   HTML/CSS (classi .mc-* nei CSS dei due client), così i testi restano nitidi
 *   a ogni dimensione. Cornice del colore del tipo, stendardo con il nome,
 *   bollino della specie e Scuola (Magie e Maghe), illustrazione, fascia con le
 *   informazioni che cambiano (Caratteristiche correnti, torre della
 *   Costruzione, stella del Prodigio). Le immagini (illustrazione
 *   ridotta, pergamena) sono in /card_images/mini/, generate da card_factory.
 * - Anteprima (/card_images/preview/<id>.webp, ~30 KB): la carta intera
 *   rimpicciolita, per la griglia del catalogo (setPreview); se è già stata
 *   scaricata fa anche da segnaposto in attesa della carta piena (showFull).
 * Le viste ingrandite usano la carta piena (/card_images/full/<id>.webp).
 */

'use strict';

const CardArt = (() => {
  // Immagini già scaricate: decodificate subito, senza un fotogramma vuoto a
  // ogni ridisegno.
  const loaded = new Set();

  // Scuola al singolare per le Magie, al plurale per le Maghe (come sulle carte stampate)
  const SCHOOLS = { anatema: 'Anatema', sortilegio: 'Sortilegio', incantesimo: 'Incantesimo' };
  const MAGE_SCHOOLS = { anatema: 'Anatemi', sortilegio: 'Sortilegi', incantesimo: 'Incantesimi' };
  const _cap = s => (s ? s[0].toUpperCase() + s.slice(1) : '');

  // Versione delle immagini delle carte, messa dal server negli HTML (main.py):
  // con il ?v= il browser le tiene in cache senza richiederle a ogni visita.
  // Ogni indirizzo di un'immagine di carta costruito nel JS passa da qui.
  const versionMeta = document.querySelector('meta[name="card-images-version"]');
  const IMAGES_V = versionMeta ? versionMeta.content : '';

  /** Indirizzo di un'immagine di card_factory/output/: kind = full, preview o mini. */
  function imageUrl(kind, baseId) {
    const url = `/card_images/${kind}/${encodeURIComponent(baseId)}.webp`;
    return IMAGES_V ? `${url}?v=${IMAGES_V}` : url;
  }

  function previewUrl(baseId) {
    return imageUrl('preview', baseId);
  }

  function miniUrl(baseId) {
    return imageUrl('mini', baseId);
  }

  /** Mostra in `img` l'anteprima della carta, ricordando quando è arrivata. */
  function setPreview(img, baseId) {
    const url = previewUrl(baseId);
    img.addEventListener('load', () => { if (img.src.endsWith(url)) loaded.add(url); }, { once: true });
    img.src = url;
  }

  /**
   * Mostra in `img` la carta vera (WebP pieno, ~200 KB). Se non è ancora stata
   * scaricata, intanto mostra l'anteprima se è già in cache (aperta dal catalogo),
   * altrimenti tiene `img` invisibile, e la sostituisce quando la carta piena
   * arriva, purché `img` mostri ancora la stessa carta. Così in partita non si
   * scaricano due versioni della stessa carta.
   */
  const fullLoaded = new Set();
  function showFull(img, baseId) {
    const full = imageUrl('full', baseId);
    img.dataset.cardId = baseId;
    if (fullLoaded.has(full)) { img.src = full; img.style.visibility = ''; return; }
    const preview = previewUrl(baseId);
    if (loaded.has(preview)) img.src = preview;
    else img.style.visibility = 'hidden';
    const probe = new Image();
    probe.onload = () => {
      fullLoaded.add(full);
      if (img.dataset.cardId === baseId) { img.src = full; img.style.visibility = ''; }
    };
    probe.src = full;
  }

  // Simboli delle carte stampate (card.html): torre delle Costruzioni e stella
  // delle Magie, vuote o piene. Il colore viene dal CSS (currentColor).
  const TOWER_PATH = 'M5 7 L5 4 L7 4 L7 6 L9 6 L9 4 L11 4 L11 6 L13 6 L13 4 L15 4 L15 6 L17 6 L17 4 L19 4 L19 7 L16.8 9 L16.3 14.5 L18.5 16.5 L19.5 20.5 L4.5 20.5 L5.5 16.5 L7.7 14.5 L7.2 9 Z';
  const STAR_PATH = 'M12 2l2.9 6.9 7.1.6-5.4 4.7 1.7 7L12 17.8 5.7 21.2l1.7-7L2 9.5l7.1-.6z';
  function _symbol(path, filled) {
    // Stesso contorno per pieno e vuoto: i due simboli hanno la stessa dimensione
    const paint = `fill="${filled ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"`;
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}" ${paint}></path></svg>`;
  }

  function _el(tag, cls, text) {
    const d = document.createElement(tag);
    d.className = cls;
    if (text != null) d.textContent = text;
    return d;
  }

  /**
   * Fascia in basso della minicarta, con lo stato corrente della carta:
   * - Guerriero: le tre Caratteristiche nei rombi, verdi se più alte di quelle
   *   stampate e rosse se più basse (info = il Guerriero in campo, o la carta).
   * - Costruzione: torre piena se completata, altrimenti il costo per
   *   completarla nell'esagono (info = { completed }).
   * - Magia: stella piena se giocandola ora si attiva il Prodigio (info = { prodigy }).
   * Ha la classe "card-keep": resta visibile sopra la carta testuale.
   */
  function _band(def, info) {
    info = info || {};
    const band = _el('div', `card-keep mc-band mc-${def.type}`);
    if (def.type === 'warrior') {
      [['att', 'ATT'], ['git', 'GIT'], ['dif', 'DIF']].forEach(([k, label]) => {
        const v = info[k] ?? def[k] ?? 0;
        const base = def[k] ?? 0;
        const s = _el('span', 'mc-dia' + (v > base ? ' up' : v < base ? ' down' : ''));
        s.appendChild(_el('b', '', String(v)));
        s.title = v === base ? `${label} ${v}` : `${label} ${v} (stampata ${base})`;
        band.appendChild(s);
      });
    } else if (def.type === 'building') {
      const done = !!info.completed;
      if (done) {
        const tower = _el('span', 'mc-sym');
        tower.innerHTML = _symbol(TOWER_PATH, true);
        band.appendChild(tower);
      } else if (!def.auto_complete) {
        band.appendChild(_el('span', 'mc-gem', String(def.completion_cost || 0)));
      }
      band.title = done ? 'Completata' : `Non completata: costo per completarla ${def.completion_cost}`;
    } else if (def.type === 'spell') {
      const star = _el('span', 'mc-sym');
      star.innerHTML = _symbol(STAR_PATH, !!info.prodigy);
      band.appendChild(star);
      band.title = info.prodigy ? 'Prodigio attivo' : 'Prodigio non attivo';
    }
    return band;
  }

  // Nome come sulla carta stampata: maiuscolo, con le iniziali più grandi
  function _nameNode(name) {
    const span = _el('span', '');
    [...String(name)].forEach(ch => {
      if (ch.toUpperCase() === ch && ch.toLowerCase() !== ch) span.appendChild(_el('span', 'ini', ch));
      else span.appendChild(document.createTextNode(ch));
    });
    return span;
  }

  // Riga sotto il nome: bollino della specie (Guerrieri) · Scuola (Magie e Maghe)
  function _kindLine(def) {
    const line = _el('div', 'mc-school');
    if (def.type === 'warrior' && def.species) {
      const dot = _el('span', `mc-dot mc-sp-${def.species}`);
      dot.title = _cap(def.species);
      line.appendChild(dot);
    }
    if (def.school) {
      if (line.firstChild) line.appendChild(_el('span', 'mc-sep', '·'));
      const names = def.type === 'warrior' ? MAGE_SCHOOLS : SCHOOLS;
      line.appendChild(_el('span', '', names[def.school] || _cap(def.school)));
    }
    return line;
  }

  /*
   * Cornice della minicarta, come quella della carta stampata (card.html → buildFrame,
   * innerSpike, spikeWindow) riportata al progetto 280×400 dei CSS (.mc-*), con la cornice
   * più spessa (16) perché in piccolo resti piena: quattro facce giunte in diagonale, più
   * chiare verso la luce in alto a sinistra; punte verso l'interno nei quattro angoli (il
   * badge del costo copre la sua); bordo a bastione della finestra. Il colore
   * del tipo viene da --mc-frame, lo spessore dei fili dal CSS (.mc-frame), così restano
   * visibili a ogni dimensione. `H` più basso di 400 taglia la carta sotto la finestra
   * (ritratti della campagna).
   */
  function frameSvg(H) {
    const W = 280, T = 16;
    const lx = -0.55, ly = -0.83, ln = Math.hypot(lx, ly);
    const facet = ([ox, oy]) => {
      const lit = (ox * lx + oy * ly) / ln;
      return lit >= 0 ? `rgba(255,226,186,${(0.03 + 0.17 * lit).toFixed(3)})`
                      : `rgba(14,4,0,${(0.06 + 0.26 * -lit).toFixed(3)})`;
    };
    const pts = P => P.map(p => p.map(v => +v.toFixed(2)).join(',')).join(' ');
    const sides = [
      [[[0, 0], [W, 0], [W - T, T], [T, T]], [0, -1]],
      [[[W, 0], [W, H], [W - T, H - T], [W - T, T]], [1, 0]],
      [[[W, H], [0, H], [T, H - T], [W - T, H - T]], [0, 1]],
      [[[0, H], [0, 0], [T, T], [T, H - T]], [-1, 0]],
    ].map(([P, out]) => `<polygon points="${pts(P)}" fill="${facet(out)}"/>`).join('');
    // Punta all'angolo (cx,cy) del corpo, verso (dx,dy): base 14 e punta 24 dall'angolo
    const spike = (cx, cy, dx, dy) => {
      const K = [cx - dx * 3.5, cy - dy * 3.5];
      const A = [cx + dx * 14, cy - dy * 0.6], B = [cx - dx * 0.6, cy + dy * 14], P = [cx + dx * 24, cy + dy * 24];
      const As = [A[0], K[1]], Bs = [K[0], B[1]];
      return `<polygon points="${pts([K, As, A, P, B, Bs])}" style="fill:var(--mc-frame)"/>
        <polygon points="${pts([K, As, A, P])}" fill="${facet([0, -dy])}"/>
        <polygon points="${pts([K, P, B, Bs])}" fill="${facet([-dx, 0])}"/>
        <polyline class="mt" points="${pts([K, P])}" stroke-opacity=".75"/>
        <polyline class="ln" points="${pts([A, P, B])}"/>`;
    };
    // Finestra (.mc-illus: 12% dai lati, dal 24% al 60% dell'altezza) con le punte
    // agli angoli, di 6 come i 16 px della carta intera
    const L = 34, R = 246, Tw = 96, Bw = 240, s = 6;
    const win = [[L + s, Tw], [R - s, Tw], [R + s, Tw - s], [R, Tw + s], [R, Bw - s], [R + s, Bw + s],
                 [R - s, Bw], [L + s, Bw], [L - s, Bw + s], [L, Bw - s], [L, Tw + s], [L - s, Tw - s]];
    const tips = [[[L + s, Tw], [L - s, Tw - s], [L, Tw + s], [L, Tw]], [[R - s, Tw], [R + s, Tw - s], [R, Tw + s], [R, Tw]],
                  [[R, Bw - s], [R + s, Bw + s], [R - s, Bw], [R, Bw]], [[L + s, Bw], [L - s, Bw + s], [L, Bw - s], [L, Bw]]]
      .map(P => `<polygon points="${pts(P)}" fill="#38261a"/>`).join('');
    return `<svg class="mc-frame" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <g class="mt" stroke-opacity=".5">${sides}</g>
      <rect class="ln" x="${T - 0.4}" y="${T - 0.4}" width="${W - 2 * T + 0.8}" height="${H - 2 * T + 0.8}"/>
      ${spike(T, T, 1, 1)}${spike(T, H - T, 1, -1)}${spike(W - T, H - T, -1, -1)}${spike(W - T, T, -1, 1)}
      ${tips}<polygon class="wn" points="${pts(win)}"/>
    </svg>`;
  }
  const FRAME_SVG = frameSvg(400);   // il testo è sempre lo stesso: costruito una volta sola

  // Parte fissa della minicarta: cornice, nome, specie/Scuola, illustrazione
  function _mini(def) {
    const root = _el('div', `card-art mc mc-${def.type}`);
    const name = _el('div', 'mc-name');
    // Nome abbreviato (mini_name in cards.json) per i pochi nomi troppo lunghi
    name.appendChild(_nameNode(def.mini_name || def.name || def.id));
    root.appendChild(name);
    root.appendChild(_kindLine(def));

    const hero = def.type === 'warrior' && !!def.evolves_from;
    const illus = _el('div', 'mc-illus' + (hero ? ' hero' : ''));
    const url = miniUrl(def.id);
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.decoding = loaded.has(url) ? 'sync' : 'async';
    img.addEventListener('load', () => loaded.add(url));
    img.addEventListener('error', () => img.remove());
    img.src = url;
    illus.appendChild(img);
    root.appendChild(illus);
    root.insertAdjacentHTML('beforeend', FRAME_SVG);
    return root;
  }

  /**
   * Trasforma una carta già costruita in versione testuale in minicarta: la
   * carta riceve la classe "has-art" (il CSS nasconde allora i testi, salvo il
   * badge del costo e gli elementi "card-keep") e sopra le compaiono la
   * minicarta e la fascia con lo stato corrente `info` (vedi _band).
   */
  function attach(cardEl, def, info) {
    if (!cardEl || !def || !def.id) return;
    cardEl.classList.add('has-art');
    cardEl.title = def.name || '';
    cardEl.appendChild(_mini(def));
    cardEl.appendChild(_band(def, info));
  }

  /**
   * Carte assegnate a un Guerriero (assigned_cards dal server: Trono, Muri di
   * Arrampicarta…), disegnate come se stesse sotto la carta, da cui sbuca solo il
   * bordo in alto: una Costruzione è la sua minicarta, un Muro il dorso, tutte un
   * po' storte (alternate a destra e a sinistra se sono più d'una). Un nuovo tipo di
   * carta assegnabile va disegnato qui, così vale per desktop e mobile.
   * getDef(instanceId) → definizione della carta.
   */
  function attachAssigned(cardEl, assigned, getDef) {
    if (!cardEl) return;
    cardEl.querySelectorAll(':scope > .mc-under').forEach(n => n.remove());
    (assigned || []).forEach((ac, i) => {
      const under = _el('div', 'mc-under');
      under.style.setProperty('--i', i);
      under.style.setProperty('--tilt', i % 2 ? -1 : 1);
      // Non data-instance-id: Motion animerebbe la carta sotto come una carta a sé
      if (ac.instance_id) under.dataset.assignedId = ac.instance_id;
      const def = ac.type !== 'wall' && ac.instance_id ? getDef(ac.instance_id) : null;
      if (def) {
        under.classList.add('mc-under-card');
        under.appendChild(_mini(def));
      } else {
        under.classList.add('mc-under-wall');
        const img = document.createElement('img');
        img.alt = '';
        img.draggable = false;
        img.src = miniUrl('retro');
        under.appendChild(img);
      }
      // Prima figlia: le carte successive sono disegnate sopra
      cardEl.insertBefore(under, cardEl.firstChild);
    });
  }

  /**
   * Carta in mano scelta come Muro: si gira e mostra il dorso (classe
   * wall-marked), con un mezzo giro in 3D come la carta del catalogo, in piccolo.
   */
  function flipWall(cardEl, on, instant = false) {
    if (!cardEl || cardEl.classList.contains('wall-marked') === on) return;
    let backImg = cardEl.querySelector(':scope > .mc-back');
    if (!backImg) {
      backImg = document.createElement('img');
      backImg.className = 'mc-back';
      backImg.alt = '';
      backImg.draggable = false;
      backImg.src = miniUrl('retro');
      cardEl.appendChild(backImg);
    }
    const apply = () => cardEl.classList.toggle('wall-marked', on);
    const still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (instant || still || !cardEl.animate) { apply(); return; }
    // Il dorso appena creato va decodificato prima di mostrarlo, se no per un
    // istante si rivede il fronte
    const ready = backImg.decode ? backImg.decode().catch(() => {}) : Promise.resolve();
    // Il costo sporge dalla carta e girando si vedrebbe troncare: sparisce prima
    // del giro e, se la carta torna di fronte, ricompare solo a giro finito
    cardEl.classList.add('flipping');
    // Fino a taglio, si cambia faccia, e di nuovo di fronte. La prima metà resta
    // ferma di taglio (fill) finché parte la seconda: tra le due non c'è un
    // fotogramma con la carta dritta
    const P = 'perspective(500px) ';
    const half = cardEl.animate([{ transform: P + 'rotateY(0deg)' }, { transform: P + 'rotateY(90deg)' }],
      { duration: 130, easing: 'ease-in', fill: 'forwards' });
    half.onfinish = () => ready.then(() => {
      apply();
      const back = cardEl.animate([{ transform: P + 'rotateY(-90deg)' }, { transform: P + 'rotateY(0deg)' }],
        { duration: 130, easing: 'ease-out' });
      half.oncancel = null;
      half.cancel();
      back.onfinish = back.oncancel = () => cardEl.classList.remove('flipping');
    });
    half.oncancel = () => cardEl.classList.remove('flipping');
  }

  /** Ridisegna solo la fascia di una minicarta già costruita (es. carta in mano riusata). */
  function update(cardEl, def, info) {
    if (!cardEl || !def) return;
    const old = cardEl.querySelector(':scope > .mc-band');
    if (old) old.replaceWith(_band(def, info));
  }

  /**
   * Stato da mostrare sulla fascia di una carta in mano: Caratteristiche
   * stampate per i Guerrieri, Prodigio per le Magie (`prodigyReady` = elenco
   * dal server, public_state → prodigy_ready), torre vuota per le Costruzioni.
   */
  function handInfo(def, iid, prodigyReady) {
    if (!def) return null;
    if (def.type === 'spell') return { prodigy: (prodigyReady || []).includes(iid) };
    if (def.type === 'building') return { completed: false };
    return def;
  }

  /**
   * Scarica in sottofondo le immagini delle minicarte indicate (pergamena e
   * illustrazioni, ~1 MB in tutto), così una carta appena pescata ha già la sua
   * immagine anche mentre vola in mano. Va chiamata entrando in partita. Le
   * anteprime no: in partita servono solo come segnaposto della carta piena.
   */
  let preloading = false;
  function preload(baseIds) {
    if (preloading) return;
    preloading = true;
    const ids = baseIds || [];
    const queue = [miniUrl('sfondo'), ...ids.map(miniUrl)].filter(u => !loaded.has(u));
    const idle = window.requestIdleCallback || (cb => setTimeout(cb, 200));
    const next = () => {
      const batch = queue.splice(0, 6);
      if (!batch.length) return;
      let pending = batch.length;
      batch.forEach(url => {
        const img = new Image();
        img.onload = () => { loaded.add(url); if (--pending === 0) idle(next); };
        img.onerror = () => { if (--pending === 0) idle(next); };
        img.src = url;
      });
    };
    idle(next);
  }

  /**
   * Voci della home disegnate come carte (.home-card.mc negli index.html):
   * ricevono la stessa cornice delle minicarte. Una volta sola, al caricamento.
   */
  function decorateHome() {
    document.querySelectorAll('.home-card').forEach(card => {
      if (!card.querySelector(':scope > .mc-frame')) card.insertAdjacentHTML('beforeend', FRAME_SVG);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', decorateHome);
  else decorateHome();

  // frameSvg e nameNode: per i pannelli disegnati come carte (campaign.js → tile)
  return { imageUrl, miniUrl, setPreview, showFull, attach, attachAssigned, flipWall, update, handInfo, preload,
           frameSvg, nameNode: _nameNode };
})();
