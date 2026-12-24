/**
 * campaign.js — Campagna e mazzi personali, comuni ai client desktop e mobile:
 * mappa delle tappe, collezione, costruzione dei mazzi, pacchetti, scelta del
 * mazzo in sala d'attesa e ricompensa a fine partita.
 *
 * Ogni client passa a Campaign.init un adattatore (`ui`) con ciò che fa a modo
 * suo: cambiare schermata, mostrare una carta, chiedere conferma, entrare in
 * partita. Le regole dei mazzi (DeckRules) sono la copia di quelle del server
 * (engine/deckbuilding.py), che ha sempre l'ultima parola; i numeri vengono
 * dallo stesso assets/data/decks.json.
 */

'use strict';

const DeckRules = (() => {
  let rules = null, defs = {};
  const RARITY = { 4: 'comune', 3: 'non_comune', 2: 'rara' };
  const RARITY_LABEL = { comune: 'Comune', non_comune: 'Non comune', rara: 'Rara' };

  function setup(r, cardDefs) { rules = r; defs = cardDefs; }
  const rarity = id => RARITY[defs[id].copies];
  const isRecruit = id => defs[id].type === 'warrior' && defs[id].subtype === 'recruit';
  const maxCopies = id => rules.max_copies[isRecruit(id) ? 'recluta' : rarity(id)];
  const total = cards => Object.values(cards).reduce((a, n) => a + n, 0);
  const count = (cards, test) => Object.entries(cards).reduce((a, [id, n]) => a + (test(defs[id]) ? n : 0), 0);

  /** Le condizioni di un mazzo, una per una: [{ok, text}]. `owned`: copie possedute (o null). */
  function checks(cards, owned = null) {
    const ids = Object.keys(cards);
    const n = total(cards);
    const recruits = count(cards, d => d.type === 'warrior' && d.subtype === 'recruit');
    const spells = count(cards, d => d.type === 'spell');
    const buildings = count(cards, d => d.type === 'building');
    const mages = count(cards, d => d.type === 'warrior' && d.subtype === 'recruit' && d.species === 'maga');
    const out = [
      { ok: n === rules.size, text: `Carte: ${n} su ${rules.size}` },
      { ok: recruits >= rules.min_recruits, text: `Reclute: ${recruits} (almeno ${rules.min_recruits})` },
      { ok: buildings <= rules.max_buildings, text: `Costruzioni: ${buildings} (al massimo ${rules.max_buildings})` },
      { ok: spells <= rules.max_spells, text: `Magie: ${spells} (al massimo ${rules.max_spells})` },
    ];
    if (spells) {
      out.push({ ok: mages >= rules.min_mages_for_spells,
        text: `Maghe per usare le Magie: ${mages} (almeno ${rules.min_mages_for_spells})` });
    }
    ids.forEach(id => {
      const base = defs[id].evolves_from;
      if (base && cards[id] > (cards[base] || 0)) {
        out.push({ ok: false, text: `${defs[id].name}: servono altrettante copie di ${defs[base].name}` });
      }
      if (cards[id] > maxCopies(id)) out.push({ ok: false, text: `${defs[id].name}: al massimo ${maxCopies(id)} copie` });
      else if (owned && cards[id] > (owned[id] || 0)) {
        out.push({ ok: false, text: `${defs[id].name}: ne possiedi ${owned[id] || 0}` });
      }
    });
    return out;
  }

  const valid = (cards, owned = null) => checks(cards, owned).every(c => c.ok);

  /** Porta il mazzo a 40 carte con quelle disponibili, senza rompere le regole. */
  function complete(cards, owned) {
    const deck = { ...cards };
    const room = id => Math.min(maxCopies(id), owned ? (owned[id] || 0) : 99) - (deck[id] || 0);
    const size = () => total(deck);
    const shuffled = list => list.map(v => [Math.random(), v]).sort((a, b) => a[0] - b[0]).map(p => p[1]);
    const all = Object.keys(defs);
    const species = new Set(Object.keys(deck).filter(id => defs[id].type === 'warrior').map(id => defs[id].species));
    // Le Specie sono libere, ma le Orde ne vogliono tre uguali: si resta su quelle
    // già scelte, o sulle due di cui si hanno più Reclute (di più solo se non bastano)
    const bySupply = ['elfo', 'nano', 'maga', 'umano'].map(s => [s,
      all.filter(id => isRecruit(id) && defs[id].species === s).reduce((a, id) => a + Math.max(0, room(id)), 0)])
      .sort((a, b) => b[1] - a[1]);
    const supply = () => bySupply.reduce((a, [s, n]) => a + (species.has(s) ? n : 0), 0);
    bySupply.forEach(([s, n]) => { if (n > 0 && (species.size < 2 || supply() < rules.min_recruits)) species.add(s); });
    const recruits = () => count(deck, d => d.type === 'warrior' && d.subtype === 'recruit');
    const fill = (ids, until) => {
      let added = true;
      while (added && !until()) {
        added = false;
        for (const id of shuffled(ids)) {
          if (until()) break;
          if (room(id) > 0) { deck[id] = (deck[id] || 0) + 1; added = true; }
        }
      }
    };
    const full = () => size() >= rules.size;
    const mine = all.filter(id => defs[id].type === 'warrior' && species.has(defs[id].species));
    fill(mine.filter(isRecruit), () => full() || recruits() >= 13);
    mine.filter(id => !isRecruit(id)).forEach(id => {
      while (!full() && room(id) > 0 && (deck[id] || 0) < Math.min(2, deck[defs[id].evolves_from] || 0)) deck[id] = (deck[id] || 0) + 1;
    });
    const mages = count(deck, d => d.type === 'warrior' && d.subtype === 'recruit' && d.species === 'maga');
    if (mages >= rules.min_mages_for_spells) {
      const cap = Math.min(rules.max_spells, 12);
      fill(all.filter(id => defs[id].type === 'spell'), () => full() || count(deck, d => d.type === 'spell') >= cap);
    }
    fill(all.filter(id => defs[id].type === 'building'),
      () => full() || count(deck, d => d.type === 'building') >= rules.max_buildings);
    fill(mine.filter(isRecruit), full);
    return deck;
  }

  return { setup, rarity, maxCopies, total, checks, valid, complete, RARITY_LABEL };
})();

const Campaign = (() => {
  const CODE_KEY = 'barb_profile', DECK_KEY = 'barb_campaign_deck';
  const DIFFICULTY = { easy: ['Facile', 1], normal: ['Normale', 2], hard: ['Difficile', 3] };
  const SPECIES = { elfo: 'Elfi', nano: 'Nani', maga: 'Maghe', umano: 'Umani' };
  const SCHOOLS = { anatema: 'Anatemi', sortilegio: 'Sortilegi', incantesimo: 'Incantesimi' };
  const TYPES = [['warrior', 'Guerrieri'], ['spell', 'Magie'], ['building', 'Costruzioni']];
  const TABS = [['map', 'Mappa'], ['decks', 'Mazzi'], ['cards', 'Carte'], ['packs', 'Pacchetti']];
  // Tinta di una busta o di un mazzo di partenza (classi .tint-* in campaign.css)
  const TINTS = { elfi: 'elfo', nani: 'nano', umani: 'umano', maghe: 'maga', anatemi: 'maga', costruzioni: 'opera' };

  let ui = null;          // adattatore del client
  let decksData = null, data = null, loading = null;
  let profile = null;     // copia del profilo sul server (null: non ancora creato)
  let tab = 'map';
  let editor = null;      // mazzo aperto nell'editor: {id, name, cards, saved, filter, group, ownedOnly}
  let cardsView = { type: 'warrior', missing: false };   // filtri della collezione
  let busy = false;

  // ---------------------------------------------------------------------------
  // Strumenti
  // ---------------------------------------------------------------------------

  /** Elemento con attributi, ascoltatori (on…) e figli; i testi restano testo. */
  function h(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    });
    children.flat(3).forEach(c => { if (c !== null && c !== undefined && c !== false) node.append(c); });
    return node;
  }

  /** Sostituisce il contenuto di `node`. Da usare al posto di replaceChildren, che
      di un figlio nullo (`condizione ? nodo : null`) scrive il testo «null». */
  function fill(node, ...children) {
    node.replaceChildren(...children.flat(3).filter(c => c !== null && c !== undefined && c !== false));
  }

  /** Disegno SVG decorativo (testo fisso scritto qui, mai dati). */
  function drawing(cls, markup) {
    const node = h('span', { class: cls, 'aria-hidden': 'true' });
    node.innerHTML = markup;
    return node;
  }

  const button = (label, onclick, kind = 'secondary', attrs = {}) =>
    h('button', { type: 'button', class: ui.buttons[kind], onclick, ...attrs }, label);
  const small = (kind = 'secondary') => ({ class: `${ui.buttons[kind]} ${ui.buttons.small}` });
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch (_) {} },
  };
  const defs = () => ui.defs();
  const code = () => store.get(CODE_KEY);
  const owned = () => (profile && profile.cards) || {};
  const started = () => !!(profile && profile.starter);
  const theme = id => decksData.themes.find(t => t.id === id);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const still = () => !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const isHero = id => defs()[id].subtype === 'hero';

  async function post(path, body = {}) {
    const res = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const out = await res.json();
    if (!res.ok) throw Object.assign(new Error(out.detail || 'Errore del server'), { status: res.status });
    return out;
  }

  /** Richiesta sul proprio profilo: aggiorna la copia locale. */
  async function call(path, body = {}) {
    const out = await post(`/campaign${path}`, { code: code(), ...body });
    if (out.profile) profile = out.profile;
    return out;
  }

  /** Un'azione alla volta, con l'errore mostrato al giocatore. */
  async function run(fn) {
    if (busy) return;
    busy = true;
    try { await fn(); } catch (e) { ui.toast(e.message, 'error'); } finally { busy = false; }
  }

  function loadData() {
    loading = loading || Promise.all(['decks', 'campaign'].map(n => fetch(`/assets/data/${n}.json`).then(r => r.json())))
      .then(([d, c]) => { decksData = d; data = c; DeckRules.setup(d.rules, defs()); })
      .catch(e => { loading = null; throw e; });
    return loading;
  }

  async function loadProfile() {
    if (!code()) { profile = null; return; }
    try {
      await call('/profile');
    } catch (e) {
      // Il codice non esiste più (es. database azzerato): si riparte da capo
      if (e.status === 404) { store.set(CODE_KEY, null); profile = null; } else throw e;
    }
  }

  /** Il profilo nasce solo quando serve: alla prima scelta o al primo mazzo salvato. */
  async function ensureProfile() {
    if (profile) return;
    const out = await post('/campaign/profile/new');
    store.set(CODE_KEY, out.code);
    profile = out.profile;
  }

  // ---------------------------------------------------------------------------
  // Pezzi comuni
  // ---------------------------------------------------------------------------

  function cardImage(id) {
    const img = h('img', { alt: defs()[id].name, loading: 'lazy', draggable: 'false' });
    CardArt.setPreview(img, id);
    return img;
  }

  const coins = n => h('span', { class: 'cmp-coins' }, h('i', { class: 'cmp-coin', 'aria-hidden': 'true' }, 'B'), `${n}`,
    h('span', { class: 'cmp-sr' }, ' Monete'));

  const art = id => h('span', { class: 'cmp-art' }, h('img', { src: CardArt.miniUrl(id), alt: '', draggable: 'false', loading: 'lazy' }));

  /** Difficoltà in rombi, come le Caratteristiche delle carte. */
  function pips(difficulty) {
    const [label, n] = DIFFICULTY[difficulty];
    return h('span', { class: 'cmp-pips', role: 'img', 'aria-label': `Difficoltà: ${label}`, title: label },
      [1, 2, 3].map(i => h('i', { class: i <= n ? 'on' : '' })));
  }

  /**
   * Pannello disegnato come una carta del gioco, con le classi delle minicarte
   * (.mc-*, vedi cardart.js) come le voci della home. `hero`: illustrazione da Eroe.
   */
  function tile({ name, sub, artId, text = null, tint = '', cls = '' }) {
    const node = h('div', { class: `cmp-tile mc ${tint ? `tint-${tint}` : ''} ${cls}` },
      h('span', { class: 'mc-name', style: `--nm:${Math.min(8.6, 100 / name.length).toFixed(2)}cqw` }, CardArt.nameNode(name)),
      h('span', { class: 'mc-school' }, sub),
      h('span', { class: `mc-illus${isHero(artId) ? ' hero' : ''}` }, h('img', { src: CardArt.miniUrl(artId), alt: '', draggable: 'false' })),
      text ? h('span', { class: 'cmp-tile-text' }, text) : null);
    node.insertAdjacentHTML('beforeend', CardArt.FRAME_SVG);
    return node;
  }

  /** Volti di un mazzo: prima gli Eroi, poi le altre carte. */
  function deckFaces(cards, n = 3) {
    const ids = Object.keys(cards).filter(id => defs()[id]);
    const weight = id => (isHero(id) ? 0 : defs()[id].type === 'warrior' ? 1 : 2);
    return ids.sort((a, b) => weight(a) - weight(b)).slice(0, n);
  }

  const speciesIn = cards => Object.keys(SPECIES).filter(s =>
    Object.keys(cards).some(id => defs()[id] && defs()[id].type === 'warrior' && defs()[id].species === s));

  function speciesOf(cards) {
    const names = speciesIn(cards).map(s => SPECIES[s]);
    if (!names.length) return 'Nessun Guerriero';
    return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} e ${names[names.length - 1]}`;
  }

  /** Bollini delle Specie, gli stessi delle minicarte. */
  const speciesLine = cards => h('span', { class: 'cmp-species' },
    speciesIn(cards).map(s => h('i', { class: `cmp-dot sp-${s}`, 'aria-hidden': 'true' })), h('span', {}, speciesOf(cards)));

  const countType = (cards, type) => Object.entries(cards).reduce((a, [id, n]) => a + (defs()[id] && defs()[id].type === type ? n : 0), 0);

  /** Composizione del mazzo: tre tratti coi colori delle cornici delle carte. */
  function mix(cards) {
    const parts = TYPES.map(([type, label]) => [type, label, countType(cards, type)]);
    return h('span', { class: 'cmp-mix', role: 'img', 'aria-label': parts.map(([, l, n]) => `${l}: ${n}`).join(', ') },
      parts.filter(p => p[2]).map(([type, label, n]) => h('i', { class: `mix-${type}`, style: `flex-grow:${n}`, title: `${label}: ${n}` }, `${n}`)));
  }

  const legend = () => h('p', { class: 'cmp-legend' }, TYPES.map(([type, label]) => h('span', {}, h('i', { class: `mix-${type}` }), label)));

  /** Quante carte per costo in Mana (Guerrieri e Costruzioni: le Magie costano Maghe). */
  function manaCurve(cards) {
    const counts = [0, 0, 0, 0, 0, 0];
    Object.entries(cards).forEach(([id, n]) => { const d = defs()[id]; if (d && d.cost_type === 'mana') counts[Math.min(5, d.cost)] += n; });
    const top = Math.max(1, ...counts);
    return h('div', { class: 'cmp-curve', role: 'img', 'aria-label': `Carte per costo in Mana: ${counts.map((n, c) => `${c}: ${n}`).join(', ')}` },
      counts.map((n, c) => h('span', { title: `Costo ${c}${c === 5 ? ' o più' : ''}: ${plural(n, 'carta', 'carte')}` },
        h('b', {}, n ? `${n}` : ''), h('i', { style: `height:${Math.round(n / top * 100)}%` }), h('em', {}, c === 5 ? '5+' : `${c}`))));
  }

  /** Riga in cima alle schede: avanzamento e Monete. */
  function status(label, n, max) {
    return h('div', { class: 'cmp-status' },
      h('div', { class: 'cmp-progress', role: 'img', 'aria-label': `${label}: ${n} su ${max}` },
        h('span', {}, label, ' ', h('b', {}, `${n}`), ` su ${max}`),
        h('span', { class: 'cmp-bar' }, h('i', { style: `width:${Math.round(n / max * 100)}%` }))),
      h('span', { class: 'cmp-purse' }, coins(profile.coins)));
  }

  const chips = (options, current, onpick, label) => h('div', { class: 'cmp-chips', role: 'group', 'aria-label': label },
    options.map(([id, text, dot]) => h('button', { type: 'button', class: `cmp-chip${id === current ? ' on' : ''}`, 'aria-pressed': String(id === current),
      onclick: () => onpick(id) }, dot ? h('i', { class: `cmp-dot sp-${dot}`, 'aria-hidden': 'true' }) : null, text)));

  // Finestra comune ai due client, con la cornice dei pannelli. `guard`: finché
  // ritorna true, Esc e il clic fuori non la chiudono.
  let dialogEl = null, dialogGuard = null;
  function closeDialog() {
    if (dialogEl) dialogEl.remove();
    dialogEl = dialogGuard = null;
  }
  const dismiss = () => { if (dialogEl && !(dialogGuard && dialogGuard())) closeDialog(); };
  function overlay(box, guard = null) {
    closeDialog();
    dialogGuard = guard;
    dialogEl = h('div', { class: 'cmp-overlay', 'data-nosnippet': true, onclick: e => { if (e.target === dialogEl) dismiss(); } }, box);
    document.body.append(dialogEl);
    return dialogEl;
  }
  function dialog(title, body, actions = [], { wide = false, cls = '' } = {}) {
    return overlay(h('div', { class: `cmp-dialog menu-frame${wide ? ' wide' : ''} ${cls}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('h2', {}, title),
      h('div', { class: 'cmp-dialog-body' }, body),
      h('div', { class: 'cmp-actions' }, actions, button('Chiudi', closeDialog))));
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') dismiss(); });

  /** Le carte di un mazzo, con le copie: per guardarlo prima di sceglierlo. */
  function showDeck(name, cards, actions = []) {
    const list = TYPES.flatMap(([type]) => ui.sorted(type).filter(d => cards[d.id]));
    dialog(name, [
      h('div', { class: 'cmp-deck-sum' }, speciesLine(cards), mix(cards), legend()),
      h('div', { class: 'cmp-grid tight' }, list.map((d, i) => h('div', { class: 'cmp-cell' },
        h('button', { type: 'button', class: 'cmp-card', 'aria-label': `${d.name}, ${plural(cards[d.id], 'copia', 'copie')}`, onclick: () => ui.showCard(list, i, cardNote) }, cardImage(d.id)),
        h('span', { class: 'cmp-times' }, `×${cards[d.id]}`)))),
    ], actions, { wide: true });
  }

  // ---------------------------------------------------------------------------
  // Schermata
  // ---------------------------------------------------------------------------

  async function open(which = 'map') {
    tab = which;
    editor = null;
    ui.show();
    ui.title('Campagna');
    fill(ui.body(), h('p', { class: 'cmp-note lead' }, 'Un momento…'));
    try {
      await loadData();
      await loadProfile();
      render();
    } catch (e) {
      fill(ui.body(), h('p', { class: 'cmp-note lead' }, 'Il server non risponde. Riprova tra poco.'),
        h('div', { class: 'cmp-actions' }, button('Riprova', () => open(which), 'primary')));
    }
  }

  /** «Indietro»: dall'editor ai mazzi, dal resto alla home. */
  function back() {
    if (!editor) { ui.home(); return; }
    const leave = () => { editor = null; tab = 'decks'; render(); };
    if (JSON.stringify([editor.name, editor.cards]) === editor.saved) leave();
    else ui.confirm('Mazzo non salvato', 'Le modifiche a questo mazzo andranno perse.', leave);
  }

  function render() {
    const body = ui.body();
    const scroll = body.scrollTop;
    if (editor) { renderEditor(body); return; }
    ui.title('Campagna');
    const views = { map: viewMap, decks: viewDecks, cards: viewCards, packs: viewPacks };
    const waiting = profile ? DeckRules.total(profile.packs) : 0;
    const sameTab = body.dataset.tab === tab;
    body.dataset.tab = tab;
    fill(body,
      h('nav', { class: 'cmp-tabs', role: 'tablist' }, TABS.map(([id, label]) =>
        h('button', { type: 'button', role: 'tab', 'aria-selected': String(id === tab), class: `cmp-tab${id === tab ? ' on' : ''}`,
          onclick: () => { tab = id; render(); } }, label,
          id === 'packs' && waiting ? h('b', { class: 'cmp-badge', title: 'Da aprire' }, `${waiting}`) : null))),
      h('div', { class: `cmp-view${sameTab ? '' : ' enter'}` }, views[tab]()));
    body.scrollTop = sameTab ? scroll : 0;
  }

  // ---------------------------------------------------------------------------
  // Mappa
  // ---------------------------------------------------------------------------

  const CHECK = '<svg viewBox="0 0 20 20"><path d="M4 10.5l4 4 8-9" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="square"/></svg>';
  const LOCK = '<svg viewBox="0 0 20 20"><path d="M6 9V6.5a4 4 0 0 1 8 0V9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M4 9h12v8H4z" fill="currentColor"/></svg>';
  const CROWN = '<svg viewBox="0 0 40 22"><path d="M3 20 1 5l9 7L20 1l10 11 9-7-2 15z" fill="#fbc402" stroke="#4a2c15" stroke-width="2" stroke-linejoin="round"/></svg>';

  // Disegni a penna dei territori (viewBox 120×60)
  const PINE = 'M0 -44 L-11 -24h5L-15 -8h30L6 -24h5Z M0 -8v8';
  const at = (x, y, s, d) => `<path d="${d}" transform="translate(${x} ${y}) scale(${s})"/>`;
  const LANDS = {
    confini: 'M2 56q18-24 36 0M28 56q22-34 46 0M88 58V20M88 23h20l6 6-6 6H88M88 40H72l-6 5 6 5h16',
    bosco: [[16, 57, .8], [40, 58, 1.15], [66, 57, .9], [90, 58, 1.2], [110, 57, .7]].map(([x, y, s]) => at(x, y, s, PINE)).join(''),
    officine: 'M6 57V32l20-14 20 14v25zM34 23V9h8v20M20 57V43h12v14M38 5q5-3 1-6M62 38h46q-3 10-20 11l4 9H70l4-9q-10-2-12-11zM84 38V26h16v6H84',
    scuole: 'M10 58V28h18v30zM5 28 19 4l14 24zM19 58V46M50 57q-13-10-2-24 2 8 6 6-1-11 7-17-1 11 6 17 8 11-4 18zM88 26q-11 15 0 22 11-7 0-22zM108 14l3 7 7 .6-5 5 1.6 7-6.6-4-6.6 4 1.6-7-5-5 7-.6z',
    barbacane: 'M6 58V22h5v-6h6v6h6v-6h6v6h5v36zM86 58V22h5v-6h6v6h6v-6h6v6h5v36zM34 58V34h6v-5h7v5h6v-5h7v5h6v-5h7v5h6v-5h7v24M52 58V48q8-10 16 0v10M20 16V2l12 4-12 5M100 16V2l12 4-12 5',
  };
  const landDrawing = id => {
    const d = LANDS[id] || LANDS.confini;
    return `<svg viewBox="-4 -4 128 66" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round">${d[0] === '<' ? d : `<path d="${d}"/>`}</svg>`;
  };

  /** Bordo frastagliato di un territorio dipinto, sempre uguale per lo stesso seme. */
  function tornEdge(seed) {
    let s = seed * 9301 + 49297;
    const rnd = max => { s = (s * 9301 + 49297) % 233280; return (s / 233280 * max).toFixed(1); };
    const top = [], right = [], bottom = [], left = [];
    for (let x = 1; x < 100; x += 3.1) { top.push(`${x.toFixed(1)}% ${rnd(7)}px`); bottom.unshift(`${x.toFixed(1)}% calc(100% - ${rnd(7)}px)`); }
    for (let y = 2; y < 100; y += 6) { right.push(`calc(100% - ${rnd(6)}px) ${y}%`); left.unshift(`${rnd(6)}px ${y}%`); }
    return `polygon(${[...top, ...right, ...bottom, ...left].join(',')})`;
  }

  const lastDeck = () => {
    const ok = profile.decks.filter(d => DeckRules.valid(d.cards, owned()));
    return ok.find(d => d.id === store.get(DECK_KEY)) || ok[0] || null;
  };

  const fight = (stage, deck) => run(async () => {
    store.set(DECK_KEY, deck.id);
    const res = await call('/start', { stage_id: stage.id, deck_id: deck.id, player_name: ui.playerName() || 'Tu' });
    closeDialog();
    ui.enter(res);
  });

  function viewMap() {
    if (!started()) return viewStart();
    const next = data.stages.find(s => !profile.wins[s.id]);
    const won = data.stages.filter(s => profile.wins[s.id]).length;
    return [
      status('Tappe superate', won, data.stages.length),
      next ? nextPanel(next) : h('section', { class: 'cmp-next done menu-frame menu-frame-small menu-frame-gold' },
        h('div', { class: 'cmp-next-text' }, h('h3', {}, 'Il Barbacane è tuo'),
          h('p', {}, `Hai superato tutte le tappe. Rigiocandole guadagni ${data.coins.win} Monete a vittoria, per completare la collezione.`))),
      theMap(next),
      profileBox(),
    ];
  }

  /** La tappa da affrontare, in cima: si riparte con un clic. */
  function nextPanel(stage) {
    const deck = lastDeck();
    const chapter = data.chapters.find(c => c.id === stage.chapter);
    const rules = stageRules(stage);
    return h('section', { class: 'cmp-next menu-frame menu-frame-small menu-frame-gold', 'aria-label': 'Prossima tappa' },
      h('span', { class: `cmp-window tint-${stage.chapter}` }, stage.foes.map(f => h('img', { class: isHero(faceOf(f.name)) ? 'hero' : null, src: CardArt.miniUrl(faceOf(f.name)), alt: '', draggable: 'false' }))),
      h('div', { class: 'cmp-next-text' },
        h('small', {}, `Prossima tappa · ${chapter.name}`),
        h('h3', {}, stage.name),
        h('p', { class: 'cmp-foe' }, `Contro ${foes(stage)}`, pips(stage.difficulty)),
        h('p', {}, stage.text),
        rules.length ? h('p', { class: 'cmp-twist' }, rules.join(' ')) : null),
      h('div', { class: 'cmp-next-go' },
        h('span', { class: 'cmp-loot-head' }, 'In palio'), loot(stage.reward),
        deck ? button('Combatti', () => fight(stage, deck), 'primary') : button('Prepara un mazzo', () => { tab = 'decks'; render(); }, 'primary'),
        h('button', { type: 'button', class: 'cmp-link', onclick: () => showStage(stage) }, deck ? `Con «${deck.name}» · cambia` : 'Dettagli')));
  }

  const foes = stage => stage.foes.map(f => f.name).join(' e ');
  /** La carta col volto di un avversario (alcuni Eroi hanno il nome in greco: vale l'id). */
  function faceOf(name) {
    const id = name.toLowerCase().replace(/ /g, '_');
    return defs()[id] ? id : 'patrizio';
  }

  let mapWatcher = null;   // ridisegna il sentiero quando la mappa cambia misura

  function theMap(next) {
    const nodes = [];
    const path = h('div', { class: 'cmp-path', 'aria-hidden': 'true' });
    const map = h('div', { class: 'cmp-map' }, path, data.chapters.map((ch, row) => {
      const stages = data.stages.filter(s => s.chapter === ch.id);
      const reached = stages.some(s => profile.wins[s.id] || s === next);
      return h('section', { class: `cmp-land land-${ch.id}${reached ? '' : ' far'}${row % 2 ? ' back' : ''}` },
        h('div', { class: 'cmp-paint', style: `clip-path:${tornEdge(row + 1)}` }),
        drawing('cmp-ink', landDrawing(ch.id)),
        h('h3', { class: 'cmp-ribbon' }, h('span', {}, ch.name)),
        h('p', { class: 'cmp-land-text' }, ch.text),
        h('div', { class: 'cmp-stages' }, stages.map(stage => {
          const node = stageNode(stage, next);
          nodes.push(node);
          return node;
        })));
    }));
    if (mapWatcher) mapWatcher.disconnect();
    mapWatcher = new ResizeObserver(() => drawPath(map, path, nodes));
    mapWatcher.observe(map);
    return h('div', { class: 'cmp-map-frame menu-frame menu-frame-small' }, map);
  }

  function stageNode(stage, next) {
    const number = data.stages.indexOf(stage) + 1;
    const done = !!profile.wins[stage.id], here = stage === next, locked = !done && !here;
    const before = data.stages[number - 2];
    return h('button', { type: 'button', 'aria-disabled': locked ? 'true' : null,
      class: `cmp-stage${done ? ' done' : ''}${locked ? ' locked' : ''}${here ? ' next' : ''}${stage.boss ? ' boss' : ''}`,
      'aria-label': `Tappa ${number}: ${stage.name}, contro ${foes(stage)}. ${done ? 'Vinta' : here ? 'Da affrontare' : 'Ancora chiusa'}`,
      onclick: () => (locked ? ui.toast(`Si apre vincendo «${before.name}»`, 'info') : showStage(stage)) },
      h('span', { class: 'cmp-medal' },
        here ? h('span', { class: 'cmp-here' }, 'Sei qui') : stage.boss ? drawing('cmp-crown', CROWN) : null,
        h('span', { class: 'cmp-medal-rim' }, h('span', { class: `cmp-medal-in${stage.foes.length > 1 ? ' two' : ''}` },
          stage.foes.map(f => h('img', { src: CardArt.miniUrl(faceOf(f.name)), alt: '', draggable: 'false', loading: 'lazy' })))),
        h('b', { class: 'cmp-num' }, `${number}`),
        done ? drawing('cmp-seal', CHECK) : locked ? drawing('cmp-seal lock', LOCK) : null),
      h('b', { class: 'cmp-stage-name' }, stage.name),
      locked ? null : h('small', {}, h('span', {}, foes(stage)), pips(stage.difficulty)));
  }

  /** Il sentiero tra una tappa e l'altra: pieno fin dove si è arrivati, poi tratteggiato. */
  function drawPath(map, path, nodes) {
    const box = map.getBoundingClientRect();
    if (!box.width) return;
    const spots = nodes.map(n => {
      const r = n.querySelector('.cmp-medal-rim').getBoundingClientRect();
      return { x: r.left - box.left + r.width / 2, y: r.top - box.top + r.height / 2, r: r.width / 2, open: !n.classList.contains('locked') };
    });
    const lines = spots.slice(1).map((b, i) => {
      const a = spots[i];
      let d;
      if (Math.abs(a.y - b.y) < a.r) {
        const dx = b.x - a.x, sway = (i % 2 ? -1 : 1) * a.r * 0.45;
        d = `M${a.x} ${a.y}C${a.x + dx * 0.4} ${a.y + sway} ${b.x - dx * 0.4} ${b.y - sway} ${b.x} ${b.y}`;
      } else {
        // Da un territorio al successivo: gira al largo dei nomi, dal lato esterno
        const side = a.x > box.width / 2 ? 1 : -1;
        const room = (side > 0 ? box.width - Math.max(a.x + a.r, b.x + b.r) : Math.min(a.x - a.r, b.x - b.r)) - 8;
        const out = Math.max(10, Math.min(room, a.r * 1.3)) * 1.25;
        d = `M${a.x + side * a.r * 0.9} ${a.y}C${a.x + side * (a.r + out)} ${a.y + 10} ${b.x + side * (b.r + out)} ${b.y - 10} ${b.x + side * b.r * 0.9} ${b.y}`;
      }
      return `<path d="${d}" class="${b.open ? 'walked' : 'ahead'}"/>`;
    });
    path.innerHTML = `<svg width="${box.width}" height="${box.height}">${lines.join('')}</svg>`;
  }

  function stageRules(stage) {
    const r = stage.rules || {}, out = [];
    const foe = stage.foes.length > 1 ? 'Ogni avversario' : stage.foes[0].name;
    if (stage.foes.length > 1) out.push(`Giochi contro ${stage.foes.length} avversari, ognuno per sé.`);
    if (stage.first) out.push('Cominci tu.');
    if (r.foe_lives) out.push(`${foe} ha ${plural(r.foe_lives, 'Vita', 'Vite')} in più.`);
    if (r.foe_walls) out.push(`${foe} ha ${plural(r.foe_walls, 'Muro', 'Muri')} in più per Bastione.`);
    if (r.my_walls < 0) out.push(`Parti con ${plural(-r.my_walls, 'Muro', 'Muri')} in meno per Bastione.`);
    if (r.foe_buildings) {
      out.push(`${foe} ha già in gioco: ${r.foe_buildings.map(b => defs()[b.id].name + (b.completed ? ' (completa)' : '')).join(', ')}.`);
    }
    return out;
  }

  const pack = id => data.packs.find(p => p.id === id);

  /** Premi di una tappa: Monete, buste e carte in miniatura. */
  function loot(reward) {
    const cards = Object.keys(reward.cards).map(id => defs()[id]);
    const bags = [...new Set(reward.packs)];
    return h('ul', { class: 'cmp-loot' },
      h('li', {}, coins(reward.coins)),
      bags.map(id => {
        const n = reward.packs.filter(p => p === id).length;
        const name = pack(id).name + (n > 1 ? ` ×${n}` : '');
        return h('li', { title: name }, booster(pack(id)), n > 1 ? h('b', { class: 'cmp-times' }, `×${n}`) : null, h('span', { class: 'cmp-sr' }, name));
      }),
      cards.map((d, i) => h('li', { title: d.name }, h('button', { type: 'button', class: 'cmp-card', 'aria-label': d.name, onclick: () => ui.showCard(cards, i, cardNote) }, cardImage(d.id)))));
  }

  function showStage(stage) {
    let chosen = lastDeck();
    const won = profile.wins[stage.id];
    const list = h('div', { class: 'cmp-choices', role: 'radiogroup', 'aria-label': 'Mazzo da usare' });
    const draw = () => fill(list, profile.decks.map(d => {
      const ok = DeckRules.valid(d.cards, owned());
      return h('button', { type: 'button', role: 'radio', 'aria-checked': String(d === chosen), disabled: !ok,
        class: `cmp-choice${d === chosen ? ' on' : ''}`, onclick: () => { chosen = d; draw(); } },
        art(deckFaces(d.cards, 1)[0] || 'patrizio'), h('b', {}, d.name), h('small', {}, ok ? speciesOf(d.cards) : 'Da sistemare'));
    }));
    draw();
    const rules = stageRules(stage);
    const [difficulty] = DIFFICULTY[stage.difficulty];
    dialog(stage.name, [
      h('div', { class: 'cmp-brief' },
        h('div', { class: `cmp-portraits${stage.foes.length > 1 ? ' two' : ''}` }, stage.foes.map(f =>
          tile({ name: f.name, sub: stage.boss ? `Capo · ${difficulty}` : difficulty, artId: faceOf(f.name), cls: 'short' }))),
        h('div', { class: 'cmp-brief-text' },
          h('p', {}, stage.text),
          rules.length ? h('ul', { class: 'cmp-rules' }, rules.map(t => h('li', {}, t))) : null,
          h('h4', {}, won ? 'Già vinta' : 'In palio'),
          won ? h('p', {}, `Rigiocandola guadagni ${data.coins.win} Monete se vinci, ${data.coins.loss} se perdi.`) : loot(stage.reward))),
      h('h4', {}, 'Il tuo mazzo'),
      list,
      chosen ? null : h('p', { class: 'cmp-note' }, 'Nessun mazzo è pronto: sistemane uno nella scheda Mazzi.'),
    ], [button('Combatti', () => { if (chosen) fight(stage, chosen); }, 'primary', { disabled: !chosen })], { cls: 'brief' });
  }

  /** Prima volta: la scelta del mazzo di partenza (o il codice di un altro dispositivo). */
  function viewStart() {
    const choose = s => run(async () => {
      await ensureProfile();
      await call('/starter', { theme_id: s.theme });
      closeDialog();
      render();
    });
    return [
      h('div', { class: 'cmp-intro' }, h('h3', {}, 'Scegli il mazzo con cui partire'),
        h('p', { class: 'cmp-note lead' }, `Nella Campagna ognuno gioca col proprio mazzo di ${decksData.rules.size} carte. Queste saranno la tua collezione: a ogni tappa vinta ne arriveranno altre, da mescolare come vuoi.`)),
      h('div', { class: 'cmp-starters' }, decksData.starters.map(s =>
        h('div', { class: 'cmp-starter' },
          tile({ name: s.name, sub: s.motto, artId: deckFaces(s.cards, 1)[0], text: theme(s.theme).plan, tint: TINTS[s.theme] }),
          speciesLine(s.cards),
          h('div', { class: 'cmp-actions' },
            button('Scegli', () => choose(s), 'primary'),
            button('Vedi le carte', () => showDeck(s.name, s.cards, [button('Scegli', () => choose(s), 'primary')])))))),
      profileBox(),
    ];
  }

  /** Codice del profilo: per ritrovare la collezione su un altro dispositivo. */
  function profileBox() {
    const input = h('input', { type: 'text', class: 'cmp-input', placeholder: 'BRB-XXXX-XXXX-XXXX', maxlength: '24', autocomplete: 'off', 'aria-label': 'Codice del profilo' });
    const load = () => run(async () => {
      const out = await post('/campaign/profile', { code: input.value });
      const use = () => { store.set(CODE_KEY, out.code); profile = out.profile; render(); ui.toast('Profilo caricato', 'success'); };
      if (profile && code() !== out.code) {
        ui.confirm('Cambiare profilo?', `Questo browser passerà all'altro profilo. Per tornare a quello attuale servirà il suo codice: ${code()}`, use);
      } else use();
    });
    return h('details', { class: 'cmp-profile' },
      h('summary', {}, profile ? 'Giocare su un altro dispositivo' : 'Hai già una Campagna su un altro dispositivo?'),
      profile ? h('p', {}, 'La collezione è legata a questo browser. Con questo codice la ritrovi ovunque: tienilo da parte, perché chi lo conosce può usare il tuo profilo.') : null,
      profile ? h('p', { class: 'cmp-code' }, code()) : null,
      h('p', {}, profile ? 'Vuoi passare a un altro profilo? Scrivi qui il suo codice.' : 'Scrivi qui il codice che trovi in fondo alla Mappa sull\'altro dispositivo.'),
      h('div', { class: 'cmp-row' }, input, button('Carica', load)));
  }

  // ---------------------------------------------------------------------------
  // Mazzi
  // ---------------------------------------------------------------------------

  /** Un mazzo: ventaglio delle sue carte, composizione e pulsanti. */
  function deckTile(name, cards, note, actions, state = '') {
    return h('div', { class: `cmp-deck ${state}` },
      h('button', { type: 'button', class: 'cmp-fan', 'aria-label': `Vedi le carte di ${name}`, onclick: () => { if (DeckRules.total(cards)) showDeck(name, cards); } },
        (deckFaces(cards).length ? deckFaces(cards) : [null]).map(id => (id ? h('span', {}, cardImage(id)) : h('span', { class: 'empty' })))),
      h('div', { class: 'cmp-deck-text' }, h('b', {}, name), speciesLine(cards), mix(cards), note ? h('small', {}, note) : null),
      h('div', { class: 'cmp-deck-actions' }, actions));
  }

  function viewDecks() {
    const mine = profile ? profile.decks : [];
    const size = decksData.rules.size;
    return [
      h('div', { class: 'cmp-head' }, h('h3', {}, 'I tuoi mazzi'), button('Nuovo mazzo', () => edit(null, 'Nuovo mazzo', {}), 'primary')),
      mine.length ? h('div', { class: 'cmp-decks' }, mine.map(d => {
        const legal = DeckRules.valid(d.cards), playable = DeckRules.valid(d.cards, owned());
        const note = playable ? 'Pronto a giocare'
          : legal ? 'Solo per le lobby: usa carte che non possiedi' : `Da sistemare: ${DeckRules.checks(d.cards).find(c => !c.ok).text}`;
        return deckTile(d.name, d.cards, note, [
          button('Modifica', () => edit(d.id, d.name, d.cards), 'secondary', small()),
          button('Elimina', () => ui.confirm(`Eliminare «${d.name}»?`, 'Le carte restano nella collezione.', () => run(async () => {
            await call('/deck/delete', { deck_id: d.id });
            render();
          })), 'secondary', small()),
        ], playable ? 'ready' : 'warn');
      })) : h('p', { class: 'cmp-note' }, 'Non hai ancora nessun mazzo: creane uno, o copia un tematico qui sotto.'),
      legend(),
      h('div', { class: 'cmp-head' }, h('h3', {}, 'Mazzi tematici')),
      h('p', { class: 'cmp-note' }, 'Già pronti per le lobby con mazzi personali. Copiane uno per cambiarlo a modo tuo.'),
      h('div', { class: 'cmp-decks' }, decksData.themes.map(t => {
        const have = Object.entries(t.cards).reduce((a, [id, n]) => a + Math.min(n, owned()[id] || 0), 0);
        return deckTile(t.name, t.cards, `${t.plan}${started() ? ` Ne possiedi ${have} carte su ${size}.` : ''}`,
          button('Copia', () => edit(null, t.name, t.cards), 'secondary', small()));
      })),
    ];
  }

  function edit(id, name, cards) {
    const empty = !DeckRules.total(cards);
    // Solo le carte possedute, a meno che il mazzo non ne usi già altre
    const ownedOnly = started() && Object.keys(cards).every(c => cards[c] <= (owned()[c] || 0));
    editor = { id, name, cards: { ...cards }, filter: 'warrior', group: null, ownedOnly };
    // Com'era all'apertura (una copia di un tematico è già una modifica da salvare)
    editor.saved = id || empty ? JSON.stringify([name, editor.cards]) : null;
    closeDialog();
    ui.body().dataset.tab = 'editor';
    ui.body().scrollTop = 0;
    render();
  }

  // Sottogruppi di ogni tipo nell'editor: Specie dei Guerrieri, Scuole delle Magie
  const GROUPS = {
    warrior: [[null, 'Tutti'], ...Object.entries(SPECIES).map(([id, label]) => [id, label, id])],
    spell: [[null, 'Tutte'], ...Object.entries(SCHOOLS)],
    building: null,
  };
  const groupOf = d => (d.type === 'warrior' ? d.species : d.school);

  function renderEditor(body) {
    ui.title('Costruisci il mazzo');
    const rules = decksData.rules;
    const name = h('input', { type: 'text', class: 'cmp-input', maxlength: '24', value: editor.name, 'aria-label': 'Nome del mazzo',
      oninput: e => { editor.name = e.target.value; } });
    const side = h('aside', { class: 'cmp-side menu-frame menu-frame-small' });
    const grid = h('div', { class: 'cmp-grid' });
    const limit = id => Math.min(DeckRules.maxCopies(id), editor.ownedOnly ? (owned()[id] || 0) : 99);

    // Cambiando una copia si aggiornano solo la sua casella e il riepilogo: la
    // griglia non si ridisegna, così non perde lo scorrimento
    const cells = new Map();
    const setCount = (id, n) => {
      if (n > 0) editor.cards[id] = n; else delete editor.cards[id];
      refreshCell(id);
      drawFilters();
      drawSide();
    };
    const refreshCell = id => {
      const c = cells.get(id);
      if (!c) return;
      const n = editor.cards[id] || 0;
      c.count.textContent = `${n}/${limit(id)}`;
      c.less.disabled = n === 0;
      c.more.disabled = n >= limit(id);
      c.cell.classList.toggle('in', n > 0);
    };
    const drawGrid = () => {
      cells.clear();
      const list = ui.sorted(editor.filter).filter(d => (!editor.ownedOnly || owned()[d.id]) && (!editor.group || groupOf(d) === editor.group));
      fill(grid, list.length ? list.map((def, i) => {
        const id = def.id;
        const less = h('button', { type: 'button', class: 'cmp-step', 'aria-label': `Togli una copia di ${def.name}`, onclick: () => setCount(id, (editor.cards[id] || 0) - 1) }, '−');
        const more = h('button', { type: 'button', class: 'cmp-step', 'aria-label': `Aggiungi una copia di ${def.name}`, onclick: () => setCount(id, (editor.cards[id] || 0) + 1) }, '+');
        const count = h('span', { class: 'cmp-count', 'aria-live': 'polite' });
        const cell = h('div', { class: 'cmp-cell' },
          h('button', { type: 'button', class: 'cmp-card', 'aria-label': def.name, onclick: () => ui.showCard(list, i, cardNote) }, cardImage(id)),
          h('div', { class: 'cmp-stepper' }, less, count, more));
        cells.set(id, { cell, less, more, count });
        return cell;
      }) : h('p', { class: 'cmp-note' }, 'Non possiedi ancora carte di questo tipo.'));
      cells.forEach((_, id) => refreshCell(id));
    };
    const refreshAll = () => { cells.forEach((_, id) => refreshCell(id)); drawFilters(); drawSide(); };

    const drawSide = () => {
      const checks = DeckRules.checks(editor.cards, editor.ownedOnly ? owned() : null);
      const ready = checks.every(c => c.ok), total = DeckRules.total(editor.cards), short = rules.size - total;
      const say = short > 1 ? `Mancano ${short} carte` : short === 1 ? 'Manca una carta' : short === -1 ? 'Una carta di troppo'
        : short < 0 ? `${-short} carte di troppo` : ready ? 'Mazzo pronto' : 'Da sistemare';
      // I primi quattro controlli (totale, Reclute, Costruzioni, Magie) si vedono già qui sotto
      const wrong = checks.slice(4).filter(c => !c.ok);
      const rows = TYPES.flatMap(([type]) => ui.sorted(type).filter(d => editor.cards[d.id]));
      const recruits = Object.entries(editor.cards).reduce((a, [id, n]) => a + (defs()[id].subtype === 'recruit' ? n : 0), 0);
      const meter = (label, n, max, ok, note) => h('div', { class: `cmp-meter${ok ? '' : ' no'}` }, h('span', {}, label), h('b', {}, note),
        h('span', { class: 'cmp-bar' }, h('i', { style: `width:${Math.min(100, Math.round(n / max * 100))}%` })));
      const spells = countType(editor.cards, 'spell'), buildings = countType(editor.cards, 'building');
      fill(side,
        h('div', { class: 'cmp-total' }, h('b', { class: ready ? 'ok' : '' }, `${total}/${rules.size}`),
          h('span', {}, say)),
        mix(editor.cards),
        h('div', { class: 'cmp-meters' },
          meter('Reclute', recruits, rules.min_recruits, recruits >= rules.min_recruits, `${recruits} · almeno ${rules.min_recruits}`),
          meter('Magie', spells, rules.max_spells, spells <= rules.max_spells, `${spells} · massimo ${rules.max_spells}`),
          meter('Costruzioni', buildings, rules.max_buildings, buildings <= rules.max_buildings, `${buildings} · massimo ${rules.max_buildings}`)),
        wrong.length ? h('ul', { class: 'cmp-wrong' }, wrong.map(c => h('li', {}, c.text))) : null,
        h('div', { class: 'cmp-curve-box' }, h('small', {}, 'Costo in Mana'), manaCurve(editor.cards)),
        h('div', { class: 'cmp-content' }, rows.length ? rows.map(d => h('button', { type: 'button', class: `cmp-line line-${d.type}`, title: 'Togli una copia',
          'aria-label': `Togli una copia di ${d.name}`, onclick: () => setCount(d.id, editor.cards[d.id] - 1) },
          h('i', {}, `${d.cost}`), h('span', {}, d.name), h('b', {}, `×${editor.cards[d.id]}`)))
          : h('p', { class: 'cmp-note' }, 'Aggiungi le carte col «+», oppure premi Completa e parti da un mazzo fatto a caso.')),
        h('div', { class: 'cmp-actions' },
          button('Vedi', () => showDeck(editor.name, editor.cards), 'secondary', { class: `${ui.buttons.secondary} cmp-only-narrow`, disabled: !total }),
          button('Completa', () => {
            editor.cards = DeckRules.complete(editor.cards, editor.ownedOnly ? owned() : null);
            refreshAll();
          }, 'secondary', { disabled: total >= rules.size }),
          button('Salva', save, 'primary')));
    };

    const filters = h('div', { class: 'cmp-tabs small' }), groups = h('div', { class: 'cmp-groups' });
    const drawFilters = () => {
      fill(filters, TYPES.map(([id, label]) => {
        const n = countType(editor.cards, id);
        return h('button', { type: 'button', class: `cmp-tab${id === editor.filter ? ' on' : ''}`,
          onclick: () => { editor.filter = id; editor.group = null; drawFilters(); drawGrid(); } }, label, n ? h('small', {}, ` ${n}`) : null);
      }));
      const options = GROUPS[editor.filter];
      fill(groups,
        options ? chips(options, editor.group, id => { editor.group = id; drawFilters(); drawGrid(); }, 'Mostra solo') : null,
        started() ? h('label', { class: 'cmp-check' }, check, 'Solo le carte che possiedo') : null);
    };
    const check = h('input', { type: 'checkbox', checked: editor.ownedOnly, onchange: e => { editor.ownedOnly = e.target.checked; drawGrid(); drawSide(); } });

    drawFilters(); drawGrid(); drawSide();
    fill(body, h('div', { class: 'cmp-editor' },
      h('div', { class: 'cmp-pool' }, h('div', { class: 'cmp-row' }, name), filters, groups, grid),
      side));
  }

  const save = () => run(async () => {
    await ensureProfile();
    const out = await call('/deck/save', { deck_id: editor.id, name: editor.name, cards: editor.cards });
    const ready = DeckRules.valid(out.deck.cards);
    editor = null;
    tab = 'decks';
    render();
    ui.toast(ready ? `«${out.deck.name}» salvato` : `«${out.deck.name}» salvato come bozza: non è ancora pronto`, ready ? 'success' : 'info');
  });

  // ---------------------------------------------------------------------------
  // Collezione
  // ---------------------------------------------------------------------------

  const cardNote = def => {
    const max = DeckRules.maxCopies(def.id);
    const have = started() ? `Ne possiedi ${owned()[def.id] || 0}. ` : '';
    return `${have}Al massimo ${max} per mazzo · ${DeckRules.RARITY_LABEL[DeckRules.rarity(def.id)]}`;
  };

  /** Schede che aspettano la scelta del mazzo di partenza. */
  const notYet = text => h('div', { class: 'cmp-intro' }, h('p', { class: 'cmp-note lead' }, text),
    button('Scegli il mazzo di partenza', () => { tab = 'map'; render(); }, 'primary'));

  function viewCards() {
    if (!started()) return notYet('La collezione comincia col mazzo di partenza.');
    const have = ids => ids.reduce((a, id) => a + Math.min(owned()[id] || 0, DeckRules.maxCopies(id)), 0);
    const most = ids => ids.reduce((a, id) => a + DeckRules.maxCopies(id), 0);
    const all = Object.keys(defs());
    const full = ui.sorted(cardsView.type);
    const list = full.filter(d => !cardsView.missing || (owned()[d.id] || 0) < DeckRules.maxCopies(d.id));
    const check = h('input', { type: 'checkbox', checked: cardsView.missing, onchange: e => { cardsView.missing = e.target.checked; render(); } });
    return [
      status('Collezione', have(all), most(all)),
      h('div', { class: 'cmp-groups' },
        chips(TYPES.map(([type, label]) => {
          const ids = ui.sorted(type).map(d => d.id);
          return [type, `${label} ${have(ids)}/${most(ids)}`];
        }), cardsView.type, id => { cardsView.type = id; render(); }, 'Tipo di carta'),
        h('label', { class: 'cmp-check' }, check, 'Solo quelle da completare')),
      list.length ? h('div', { class: 'cmp-grid' }, list.map((def, i) => {
        const n = owned()[def.id] || 0, max = DeckRules.maxCopies(def.id);
        return h('div', { class: `cmp-cell${n ? '' : ' missing'}${n >= max ? ' full' : ''}` },
          h('button', { type: 'button', class: 'cmp-card', 'aria-label': `${def.name}, ${n} su ${max}`, onclick: () => ui.showCard(list, i, cardNote) }, cardImage(def.id)),
          h('span', { class: 'cmp-copies', 'aria-hidden': 'true' }, Array.from({ length: max }, (_, k) => h('i', { class: k < n ? 'on' : '' }))));
      })) : h('p', { class: 'cmp-note lead' }, 'Le hai tutte: complimenti.'),
    ];
  }

  // ---------------------------------------------------------------------------
  // Pacchetti
  // ---------------------------------------------------------------------------

  /** La busta di un pacchetto. */
  const booster = p => h('span', { class: `cmp-booster tint-${TINTS[p.id]}`, 'aria-hidden': 'true' },
    h('span', { class: 'cmp-booster-in' },
      h('img', { src: '/assets/images/logos/logo.png', alt: '', class: 'cmp-booster-logo', draggable: 'false' }),
      h('span', { class: 'cmp-booster-art' }, h('img', { src: CardArt.miniUrl(p.art), alt: '', draggable: 'false' })),
      h('b', { style: `font-size:${Math.min(13.5, 100 / p.label.length).toFixed(1)}cqw` }, p.label)));

  function viewPacks() {
    if (!started()) return notYet('I pacchetti si aprono dopo aver scelto il mazzo di partenza.');
    const ready = data.packs.filter(p => profile.packs[p.id]);
    return [
      h('div', { class: 'cmp-head' }, h('h3', {}, ready.length ? 'Da aprire' : 'Bottega'), h('span', { class: 'cmp-purse' }, coins(profile.coins))),
      ready.length ? h('div', { class: 'cmp-packs ready' }, ready.map(p => {
        const n = profile.packs[p.id];
        return h('div', { class: 'cmp-pack' },
          h('button', { type: 'button', class: 'cmp-pack-open', 'aria-label': `Apri: ${p.name}`, onclick: () => openPack(p) }, booster(p), n > 1 ? h('b', { class: 'cmp-times' }, `×${n}`) : null),
          h('b', {}, p.name),
          button('Apri', () => openPack(p), 'primary'));
      })) : null,
      ready.length ? h('div', { class: 'cmp-head' }, h('h3', {}, 'Bottega')) : null,
      h('p', { class: 'cmp-note' }, 'Cinque carte per pacchetto, prima quelle che ti mancano.'),
      h('div', { class: 'cmp-packs' }, data.packs.map(p => h('div', { class: `cmp-pack${profile.coins < p.price ? ' poor' : ''}` },
        booster(p),
        h('b', {}, p.name),
        h('small', {}, p.text),
        button(['Compra ', coins(p.price)], () => run(async () => {
          await call('/pack/buy', { pack_id: p.id });
          render();
          ui.body().scrollTop = 0;
        }), 'secondary', { disabled: profile.coins < p.price })))),
      h('p', { class: 'cmp-note' }, `Le Monete si guadagnano giocando: ${data.coins.win} per una tappa rivinta, ${data.coins.loss} per una sconfitta. Una carta di cui hai già tutte le copie vale ${data.duplicate_coins} Monete.`),
    ];
  }

  const resultTag = c => h('span', { class: `cmp-tag${c.new ? ' ok' : c.coins ? ' gold' : ''}` }, c.new ? 'Nuova' : c.coins ? `+${c.coins} Monete` : 'Altra copia');

  /** Carte ottenute, già scoperte (fine partita). */
  function cardResults(cards) {
    return h('div', { class: 'cmp-reveal' }, cards.map((c, i) => h('div', { class: 'cmp-cell', style: `--i:${i}` },
      h('span', { class: 'cmp-card' }, cardImage(c.id)), resultTag(c))));
  }

  const openPack = p => run(async () => {
    const out = await call('/pack/open', { pack_id: p.id });
    render();
    showOpening(p, out.cards);
  });

  /**
   * Apertura: la busta si strappa, le carte escono coperte e si girano una alla
   * volta (o tutte insieme). Solo da girata una carta dice cos'è, anche a chi
   * usa un lettore di schermo. Il premio è già nella collezione: chiudere prima
   * non fa perdere nulla.
   */
  function showOpening(p, cards) {
    let hidden = cards.length;
    const list = cards.map(c => defs()[c.id]);
    const say = h('p', { class: 'cmp-open-hint', 'aria-live': 'polite' }, 'Gira le carte una alla volta');
    const actions = h('div', { class: 'cmp-actions' });
    const cells = cards.map((c, i) => {
      const def = defs()[c.id];
      const front = h('img', { class: 'front', alt: '', draggable: 'false' });
      CardArt.setPreview(front, c.id);
      const btn = h('button', { type: 'button', class: 'cmp-flip', 'aria-label': `Carta coperta ${i + 1} di ${cards.length}: gira` },
        h('span', { class: 'cmp-flip-in' }, h('img', { class: 'back', src: CardArt.miniUrl('retro'), alt: '', draggable: 'false' }), front));
      const cell = h('div', { class: `cmp-cell${isHero(c.id) || DeckRules.rarity(c.id) === 'rara' ? ' rare' : ''}`, style: `--i:${i}` }, btn,
        h('span', { class: 'cmp-flip-tag' }));
      const flip = () => {
        if (cell.classList.contains('open')) { ui.showCard(list, i, cardNote); return; }
        cell.classList.add('open');
        btn.setAttribute('aria-label', def.name);
        fill(cell.lastChild, resultTag(c));
        hidden -= 1;
        say.textContent = hidden ? `${def.name}${c.new ? ': nuova!' : ''}` : 'Tutte nella tua collezione';
        if (!hidden) drawActions();
      };
      btn.addEventListener('click', flip);
      return { cell, flip };
    });
    const flipAll = () => cells.filter(c => !c.cell.classList.contains('open')).forEach((c, k) => setTimeout(c.flip, still() ? 0 : k * 170));
    const drawActions = () => {
      const left = profile.packs[p.id] || 0;
      fill(actions, hidden ? button('Gira tutte', () => { fill(actions); flipAll(); })
        : [left ? button(`Aprine un altro (${left})`, () => openPack(p), 'primary') : null, button('Chiudi', closeDialog, left ? 'secondary' : 'primary')]);
    };
    drawActions();
    overlay(h('div', { class: 'cmp-opening', role: 'dialog', 'aria-modal': 'true', 'aria-label': p.name },
      h('h2', {}, p.name), say,
      h('div', { class: 'cmp-open-stage' }, h('div', { class: 'cmp-tear' }, booster(p), booster(p)),
        h('div', { class: 'cmp-reveal deal' }, cells.map(c => c.cell))),
      actions), () => hidden > 0);
  }

  // ---------------------------------------------------------------------------
  // Sala d'attesa: scelta del mazzo
  // ---------------------------------------------------------------------------

  /** `onPick` riceve i parametri per /lobby/deck. `forBot`: solo i tematici. */
  async function pickDeck(title, onPick, forBot = false) {
    try {
      await loadData();
      if (!forBot && !profile) await loadProfile();
    } catch (_) { ui.toast('Il server non risponde: riprova', 'error'); return; }
    const choose = params => { closeDialog(); onPick(params); };
    const mine = !forBot && profile ? profile.decks : [];
    const use = (params, ok = true) => button('Usa', () => choose(params), 'primary', { ...small('primary'), disabled: !ok });
    dialog(title, [
      mine.length ? h('h4', {}, 'I tuoi mazzi') : null,
      mine.map(d => {
        const ok = DeckRules.valid(d.cards);
        return deckTile(d.name, d.cards, ok ? null : 'Da sistemare', use({ code: code(), deck_id: d.id }, ok), ok ? '' : 'warn');
      }),
      h('h4', {}, 'Mazzi tematici'),
      decksData.themes.map(t => deckTile(t.name, t.cards, t.plan, use({ theme_id: t.id }))),
      forBot ? null : h('p', { class: 'cmp-note' }, 'Un mazzo tutto tuo si costruisce dalla home: Campagna, scheda Mazzi.'),
    ], [], { wide: true });
  }

  /** Pulsante col mazzo di un posto in sala d'attesa (o solo il nome, se non lo si può cambiare). */
  function seatDeck(player, canChange, onPick) {
    if (!player.deck) return null;
    if (!canChange) return h('span', { class: 'cmp-seat-deck' }, player.deck.name);
    return h('button', { type: 'button', class: 'cmp-seat-deck change', title: 'Cambia mazzo', 'aria-label': `Mazzo: ${player.deck.name}. Cambia`,
      onclick: () => pickDeck(player.is_bot ? `Mazzo di ${player.name}` : 'Scegli il tuo mazzo', onPick, player.is_bot) }, player.deck.name);
  }

  // ---------------------------------------------------------------------------
  // Fine partita
  // ---------------------------------------------------------------------------

  /** Esito della tappa nella schermata di fine partita (`box` si svuota negli altri casi). */
  async function showResult(state, box) {
    fill(box);
    const info = state.mode === 'campaign' && state.campaign;
    if (!info) return;
    try { await loadData(); } catch (_) { return; }
    const stage = data.stages.find(s => s.id === info.stage_id), r = info.reward || {};
    if (!stage) return;
    const index = data.stages.indexOf(stage);
    fill(box,
      h('h3', {}, r.won ? (r.first ? `Tappa superata: ${stage.name}` : stage.name) : `${stage.name}: da riprovare`),
      r.coins ? h('p', {}, 'Hai guadagnato ', coins(r.coins)) : null,
      r.cards && r.cards.length ? cardResults(r.cards) : null,
      r.packs && r.packs.length ? h('p', {}, `Da aprire: ${r.packs.map(id => pack(id).name).join(', ')}`) : null,
      r.won && r.first && index === data.stages.length - 1 ? h('p', {}, 'Hai finito la campagna. Le tappe si possono rigiocare per completare la collezione.') : null,
      h('div', { class: 'cmp-actions' }, button('Torna alla mappa', () => ui.toMap(), r.won ? 'primary' : 'secondary')));
  }

  function init(adapter) { ui = adapter; }

  return { init, open, back, pickDeck, seatDeck, showResult };
})();
