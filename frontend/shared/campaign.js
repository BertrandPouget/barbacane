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
    const species = new Set(ids.filter(id => defs[id].type === 'warrior').map(id => defs[id].species));
    const recruits = count(cards, d => d.type === 'warrior' && d.subtype === 'recruit');
    const spells = count(cards, d => d.type === 'spell');
    const buildings = count(cards, d => d.type === 'building');
    const mages = count(cards, d => d.type === 'warrior' && d.subtype === 'recruit' && d.species === 'maga');
    const out = [
      { ok: n === rules.size, text: `Carte: ${n} su ${rules.size}` },
      { ok: recruits >= rules.min_recruits, text: `Reclute: ${recruits} (almeno ${rules.min_recruits})` },
      { ok: species.size <= rules.max_species, text: `Specie: ${species.size} (al massimo ${rules.max_species})` },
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
    // Specie: prima quelle già scelte, poi quelle di cui si hanno più Reclute
    const bySupply = ['elfo', 'nano', 'maga', 'umano'].map(s => [s,
      all.filter(id => isRecruit(id) && defs[id].species === s).reduce((a, id) => a + Math.max(0, room(id)), 0)])
      .sort((a, b) => b[1] - a[1]);
    bySupply.forEach(([s, n]) => { if (n > 0 && species.size < rules.max_species) species.add(s); });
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
  const DIFFICULTY = { easy: 'Facile', normal: 'Normale', hard: 'Difficile' };
  const SPECIES = { elfo: 'Elfi', nano: 'Nani', maga: 'Maghe', umano: 'Umani' };
  const TABS = [['map', 'Mappa'], ['decks', 'Mazzi'], ['cards', 'Carte'], ['packs', 'Pacchetti']];

  let ui = null;          // adattatore del client
  let decksData = null, data = null, loading = null;
  let profile = null;     // copia del profilo sul server (null: non ancora creato)
  let tab = 'map';
  let editor = null;      // mazzo aperto nell'editor: {id, name, cards, saved, filter, ownedOnly}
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

  const button = (label, onclick, kind = 'secondary', attrs = {}) =>
    h('button', { type: 'button', class: ui.buttons[kind], onclick, ...attrs }, label);
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch (_) {} },
  };
  const defs = () => ui.defs();
  const code = () => store.get(CODE_KEY);
  const owned = () => (profile && profile.cards) || {};
  const theme = id => decksData.themes.find(t => t.id === id);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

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

  const coins = n => h('span', { class: 'cmp-coins' }, h('i', { class: 'cmp-coin', 'aria-hidden': 'true' }), `${n}`,
    h('span', { class: 'cmp-sr' }, ' Monete'));

  const art = id => h('span', { class: 'cmp-art' }, h('img', { src: CardArt.miniUrl(id), alt: '', draggable: 'false', loading: 'lazy' }));

  /** Volto di un mazzo: il primo Eroe (o la prima carta) che contiene. */
  function deckFace(cards) {
    const ids = Object.keys(cards).filter(id => defs()[id]);
    return ids.find(id => defs()[id].subtype === 'hero') || ids[0] || 'patrizio';
  }

  function speciesOf(cards) {
    const set = new Set(Object.keys(cards).filter(id => defs()[id] && defs()[id].type === 'warrior').map(id => defs()[id].species));
    return [...set].map(s => SPECIES[s]).join(' e ') || 'Nessun Guerriero';
  }

  /** Finestra comune ai due client, con la cornice dei pannelli. */
  let dialogEl = null;
  function closeDialog() {
    if (dialogEl) dialogEl.remove();
    dialogEl = null;
  }
  function dialog(title, body, actions = [], { wide = false } = {}) {
    closeDialog();
    dialogEl = h('div', { class: 'cmp-overlay', 'data-nosnippet': true, onclick: e => { if (e.target === dialogEl) closeDialog(); } },
      h('div', { class: `cmp-dialog menu-frame${wide ? ' wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('h2', {}, title),
        h('div', { class: 'cmp-dialog-body' }, body),
        h('div', { class: 'cmp-actions' }, actions, button('Chiudi', closeDialog))));
    document.body.append(dialogEl);
    return dialogEl;
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDialog(); });

  // ---------------------------------------------------------------------------
  // Schermata
  // ---------------------------------------------------------------------------

  async function open(which = 'map') {
    tab = which;
    editor = null;
    ui.show();
    ui.title('Campagna');
    ui.body().replaceChildren(h('p', { class: 'cmp-note' }, 'Un momento…'));
    try {
      await loadData();
      await loadProfile();
      render();
    } catch (e) {
      ui.body().replaceChildren(h('p', { class: 'cmp-note' }, 'Il server non risponde. Riprova tra poco.'),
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
    body.replaceChildren(
      h('nav', { class: 'cmp-tabs', role: 'tablist' }, TABS.map(([id, label]) =>
        h('button', { type: 'button', role: 'tab', 'aria-selected': String(id === tab), class: `cmp-tab${id === tab ? ' on' : ''}`,
          onclick: () => { tab = id; render(); } }, label,
          id === 'packs' && waiting ? h('b', { class: 'cmp-badge' }, `${waiting}`) : null))),
      h('div', { class: 'cmp-view' }, views[tab]()));
    body.scrollTop = sameTab ? scroll : 0;
  }

  // ---------------------------------------------------------------------------
  // Mappa
  // ---------------------------------------------------------------------------

  function viewMap() {
    if (!profile || !profile.starter) return viewStart();
    let open = true;   // si apre una tappa alla volta: la prima non ancora vinta
    let number = 0;
    const won = data.stages.filter(s => profile.wins[s.id]).length;
    return [
      h('div', { class: 'cmp-status' }, h('span', {}, `Tappe superate: ${won} su ${data.stages.length}`), coins(profile.coins)),
      data.chapters.map(ch => h('section', { class: 'cmp-chapter' },
        h('h3', {}, ch.name),
        h('p', { class: 'cmp-note' }, ch.text),
        h('div', { class: 'cmp-stages' }, data.stages.filter(s => s.chapter === ch.id).map(stage => {
          number += 1;
          const done = !!profile.wins[stage.id];
          const locked = !open;
          if (!done) open = false;
          return h('button', { type: 'button', disabled: locked,
            class: `cmp-stage${done ? ' done' : ''}${locked ? ' locked' : ''}${!done && !locked ? ' next' : ''}${stage.boss ? ' boss' : ''}`,
            onclick: () => showStage(stage) },
            h('span', { class: 'cmp-num' }, h('span', {}, `${number}`)),
            art(foeFace(stage)),
            h('span', { class: 'cmp-stage-text' },
              h('b', {}, stage.name),
              h('small', {}, locked ? 'Da aprire' : `${stage.foes.map(f => f.name).join(' e ')} · ${DIFFICULTY[stage.difficulty]}`)),
            done ? h('span', { class: 'cmp-tag ok' }, 'Vinta') : stage.boss ? h('span', { class: 'cmp-tag' }, 'Capo') : null);
        })))),
      profileBox(),
    ];
  }

  function foeFace(stage) {
    const byName = Object.values(defs()).find(d => d.name === stage.foes[0].name);
    return byName ? byName.id : 'patrizio';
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

  const packName = id => data.packs.find(p => p.id === id).name;

  function rewardList(reward) {
    const names = Object.entries(reward.cards).map(([id, n]) => defs()[id].name + (n > 1 ? ` ×${n}` : ''));
    return h('ul', { class: 'cmp-list' }, h('li', {}, `${reward.coins} Monete`),
      reward.packs.map(p => h('li', {}, packName(p))), h('li', {}, `Carte: ${names.join(', ')}`));
  }

  function showStage(stage) {
    const usable = profile.decks.map(d => ({ d, ok: DeckRules.valid(d.cards, owned()) }));
    const last = store.get(DECK_KEY);
    let chosen = (usable.find(u => u.ok && u.d.id === last) || usable.find(u => u.ok) || {}).d || null;
    const won = profile.wins[stage.id];
    const list = h('div', { class: 'cmp-choices', role: 'radiogroup', 'aria-label': 'Mazzo da usare' });
    const draw = () => list.replaceChildren(...usable.map(({ d, ok }) =>
      h('button', { type: 'button', role: 'radio', 'aria-checked': String(d === chosen), disabled: !ok,
        class: `cmp-choice${d === chosen ? ' on' : ''}`, onclick: () => { chosen = d; draw(); } },
        h('b', {}, d.name), h('small', {}, ok ? speciesOf(d.cards) : 'Da sistemare'))));
    draw();
    const rules = stageRules(stage);
    dialog(stage.name, [
      h('p', {}, stage.text),
      rules.length ? h('ul', { class: 'cmp-list' }, rules.map(t => h('li', {}, t))) : null,
      h('h4', {}, won ? 'Ricompensa per chi la rigioca' : 'Ricompensa'),
      won ? h('p', {}, `${data.coins.win} Monete a vittoria, ${data.coins.loss} se perdi.`) : rewardList(stage.reward),
      h('h4', {}, 'Il tuo mazzo'),
      list,
      chosen ? null : h('p', { class: 'cmp-note' }, 'Nessun mazzo è pronto: sistemane uno nella scheda Mazzi.'),
    ], [button('Combatti', () => run(async () => {
      if (!chosen) return;
      store.set(DECK_KEY, chosen.id);
      const res = await call('/start', { stage_id: stage.id, deck_id: chosen.id, player_name: ui.playerName() || 'Tu' });
      closeDialog();
      ui.enter(res);
    }), 'primary', { disabled: !chosen })]);
  }

  /** Prima volta: la scelta del mazzo di partenza (o il codice di un altro dispositivo). */
  function viewStart() {
    return [
      h('p', { class: 'cmp-note lead' },
        `Qui ognuno gioca col proprio mazzo di ${decksData.rules.size} carte. Scegline uno per cominciare: sarà la tua collezione, e a ogni tappa vinta arriveranno altre carte.`),
      h('div', { class: 'cmp-starters' }, decksData.starters.map(s =>
        h('div', { class: 'cmp-starter menu-frame menu-frame-small' },
          h('h3', {}, s.name),
          h('p', { class: 'cmp-sub' }, `${speciesOf(s.cards)} · ${s.motto}`),
          h('div', { class: 'cmp-fan' }, starterFaces(s).map(id =>
            h('button', { type: 'button', class: 'cmp-fan-card', 'aria-label': defs()[id].name, onclick: () => ui.showCard([defs()[id]], 0) }, cardImage(id)))),
          h('p', {}, theme(s.theme).plan),
          button('Scegli', () => run(async () => {
            await ensureProfile();
            await call('/starter', { theme_id: s.theme });
            render();
          }), 'primary')))),
      profileBox(),
    ];
  }

  const starterFaces = s => Object.keys(s.cards).filter(id => defs()[id].type === 'warrior')
    .sort((a, b) => (defs()[b].subtype === 'hero') - (defs()[a].subtype === 'hero')).slice(0, 3);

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
      h('summary', {}, 'Giocare su un altro dispositivo'),
      profile ? h('p', {}, 'La collezione è legata a questo browser. Con questo codice la ritrovi ovunque: tienilo da parte, perché chi lo conosce può usare il tuo profilo.') : null,
      profile ? h('p', { class: 'cmp-code' }, code()) : null,
      h('p', {}, 'Hai già un codice? Scrivilo qui.'),
      h('div', { class: 'cmp-row' }, input, button('Carica', load)));
  }

  // ---------------------------------------------------------------------------
  // Mazzi
  // ---------------------------------------------------------------------------

  function deckRow(name, cards, note, actions, state = '') {
    return h('div', { class: `cmp-deck ${state}` }, art(deckFace(cards)),
      h('div', { class: 'cmp-deck-text' }, h('b', {}, name), h('small', {}, note)),
      h('div', { class: 'cmp-deck-actions' }, actions));
  }

  function viewDecks() {
    const mine = profile ? profile.decks : [];
    const small = { class: `${ui.buttons.secondary} ${ui.buttons.small}` };
    return [
      h('div', { class: 'cmp-status' }, h('span', {}, 'I tuoi mazzi'),
        button('Nuovo mazzo', () => edit(null, 'Nuovo mazzo', {}), 'primary')),
      mine.length ? mine.map(d => {
        const legal = DeckRules.valid(d.cards), playable = DeckRules.valid(d.cards, owned());
        const note = playable ? speciesOf(d.cards)
          : legal ? 'Solo per le lobby: usa carte che non possiedi' : `Da sistemare: ${DeckRules.checks(d.cards).find(c => !c.ok).text}`;
        return deckRow(d.name, d.cards, note, [
          button('Modifica', () => edit(d.id, d.name, d.cards), 'secondary', small),
          button('Elimina', () => ui.confirm(`Eliminare «${d.name}»?`, 'Le carte restano nella collezione.', () => run(async () => {
            await call('/deck/delete', { deck_id: d.id });
            render();
          })), 'secondary', small),
        ], playable ? '' : 'warn');
      }) : h('p', { class: 'cmp-note' }, 'Non hai ancora nessun mazzo.'),
      h('h3', {}, 'Mazzi tematici'),
      h('p', { class: 'cmp-note' }, 'Pronti da giocare nelle lobby con mazzi personali. Qui puoi copiarli e cambiarli.'),
      decksData.themes.map(t => {
        const have = Object.entries(t.cards).reduce((a, [id, n]) => a + Math.min(n, owned()[id] || 0), 0);
        return deckRow(t.name, t.cards, `${speciesOf(t.cards)}. ${t.plan}${profile ? ` Ne possiedi ${have} carte su ${decksData.rules.size}.` : ''}`,
          button('Copia', () => edit(null, t.name, t.cards), 'secondary', small));
      }),
    ];
  }

  function edit(id, name, cards) {
    const empty = !DeckRules.total(cards);
    // Solo le carte possedute, a meno che il mazzo non ne usi già altre
    const ownedOnly = !!(profile && profile.starter)
      && Object.keys(cards).every(c => cards[c] <= (owned()[c] || 0));
    editor = { id, name, cards: { ...cards }, filter: 'warrior', ownedOnly };
    // Com'era all'apertura (una copia di un tematico è già una modifica da salvare)
    editor.saved = id || empty ? JSON.stringify([name, editor.cards]) : null;
    ui.body().dataset.tab = 'editor';
    ui.body().scrollTop = 0;
    render();
  }

  const FILTERS = [['warrior', 'Guerrieri'], ['spell', 'Magie'], ['building', 'Costruzioni']];

  function renderEditor(body) {
    ui.title('Costruisci il mazzo');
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
      const list = ui.sorted(editor.filter).filter(d => !editor.ownedOnly || owned()[d.id]);
      grid.replaceChildren(...(list.length ? list.map((def, i) => {
        const id = def.id;
        const less = h('button', { type: 'button', class: 'cmp-step', 'aria-label': `Togli una copia di ${def.name}`, onclick: () => setCount(id, (editor.cards[id] || 0) - 1) }, '−');
        const more = h('button', { type: 'button', class: 'cmp-step', 'aria-label': `Aggiungi una copia di ${def.name}`, onclick: () => setCount(id, (editor.cards[id] || 0) + 1) }, '+');
        const count = h('span', { class: 'cmp-count', 'aria-live': 'polite' });
        const cell = h('div', { class: 'cmp-cell' },
          h('button', { type: 'button', class: 'cmp-card', 'aria-label': def.name, onclick: () => ui.showCard(list, i, cardNote) }, cardImage(id)),
          h('div', { class: 'cmp-stepper' }, less, count, more));
        cells.set(id, { cell, less, more, count });
        return cell;
      }) : [h('p', { class: 'cmp-note' }, 'Non possiedi ancora carte di questo tipo.')]));
      cells.forEach((_, id) => refreshCell(id));
    };
    const drawSide = () => {
      const checks = DeckRules.checks(editor.cards, editor.ownedOnly ? owned() : null);
      const ok = checks.every(c => c.ok);
      const rows = FILTERS.flatMap(([type]) => ui.sorted(type).filter(d => editor.cards[d.id]));
      side.replaceChildren(
        h('div', { class: 'cmp-total' }, h('b', { class: ok ? 'ok' : '' }, `${DeckRules.total(editor.cards)}/${decksData.rules.size}`),
          h('span', {}, ok ? 'Mazzo pronto' : checks.find(c => !c.ok).text)),
        h('ul', { class: 'cmp-checks' }, checks.map(c => h('li', { class: c.ok ? 'ok' : 'no' }, c.text))),
        h('div', { class: 'cmp-content' }, rows.map(d => h('button', { type: 'button', class: 'cmp-line', title: 'Togli una copia',
          'aria-label': `Togli una copia di ${d.name}`, onclick: () => setCount(d.id, editor.cards[d.id] - 1) },
          h('span', {}, d.name), h('b', {}, `×${editor.cards[d.id]}`)))),
        h('div', { class: 'cmp-actions' },
          button('Completa', () => {
            editor.cards = DeckRules.complete(editor.cards, editor.ownedOnly ? owned() : null);
            cells.forEach((_, id) => refreshCell(id));
            drawSide();
          }, 'secondary', { disabled: DeckRules.total(editor.cards) >= decksData.rules.size }),
          button('Salva', save, 'primary')));
    };
    const filters = h('div', { class: 'cmp-tabs small' });
    const drawFilters = () => filters.replaceChildren(...FILTERS.map(([id, label]) =>
      h('button', { type: 'button', class: `cmp-tab${id === editor.filter ? ' on' : ''}`, onclick: () => { editor.filter = id; drawFilters(); drawGrid(); } }, label)));
    const check = h('input', { type: 'checkbox', checked: editor.ownedOnly, onchange: e => { editor.ownedOnly = e.target.checked; drawGrid(); drawSide(); } });

    drawFilters(); drawGrid(); drawSide();
    body.replaceChildren(h('div', { class: 'cmp-editor' },
      h('div', { class: 'cmp-pool' },
        h('div', { class: 'cmp-row' }, name),
        filters,
        profile && profile.starter ? h('label', { class: 'cmp-check' }, check, 'Solo le carte che possiedo') : null,
        grid),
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
  // Collezione e pacchetti
  // ---------------------------------------------------------------------------

  const cardNote = def => {
    const max = DeckRules.maxCopies(def.id);
    const have = profile && profile.starter ? `Ne possiedi ${owned()[def.id] || 0}. ` : '';
    return `${have}Al massimo ${max} per mazzo · ${DeckRules.RARITY_LABEL[DeckRules.rarity(def.id)]}`;
  };

  function viewCards() {
    if (!profile || !profile.starter) return h('p', { class: 'cmp-note lead' }, 'La collezione comincia col mazzo di partenza: sceglilo nella Mappa.');
    const all = Object.keys(defs());
    const have = all.reduce((a, id) => a + Math.min(owned()[id] || 0, DeckRules.maxCopies(id)), 0);
    const total = all.reduce((a, id) => a + DeckRules.maxCopies(id), 0);
    return [
      h('div', { class: 'cmp-status' }, h('span', {}, `Collezione: ${have} carte su ${total}`), coins(profile.coins)),
      FILTERS.map(([type, label]) => {
        const list = ui.sorted(type);
        return [h('h3', {}, label), h('div', { class: 'cmp-grid' }, list.map((def, i) => {
          const n = owned()[def.id] || 0;
          return h('div', { class: `cmp-cell${n ? '' : ' missing'}` },
            h('button', { type: 'button', class: 'cmp-card', 'aria-label': `${def.name}, ${n} possedute`, onclick: () => ui.showCard(list, i, cardNote) }, cardImage(def.id)),
            h('div', { class: 'cmp-stepper' }, h('span', { class: 'cmp-count' }, `${n}/${DeckRules.maxCopies(def.id)}`)));
        }))];
      }),
    ];
  }

  function viewPacks() {
    if (!profile || !profile.starter) return h('p', { class: 'cmp-note lead' }, 'I pacchetti si aprono dopo aver scelto il mazzo di partenza, nella Mappa.');
    return [
      h('div', { class: 'cmp-status' }, h('span', {}, 'Cinque carte per pacchetto, prima quelle che ti mancano'), coins(profile.coins)),
      h('div', { class: 'cmp-packs' }, data.packs.map(p => {
        const n = profile.packs[p.id] || 0;
        return h('div', { class: `cmp-pack menu-frame menu-frame-small${n ? ' menu-frame-gold' : ''}` },
          art(p.art),
          h('h3', {}, p.name),
          h('p', {}, p.text),
          n ? button(n > 1 ? `Apri (${n})` : 'Apri', () => openPack(p), 'primary')
            : button([`Compra per `, coins(p.price)], () => run(async () => { await call('/pack/buy', { pack_id: p.id }); render(); }),
              'secondary', { disabled: profile.coins < p.price }));
      })),
      h('p', { class: 'cmp-note' }, `Le Monete si guadagnano giocando: ${data.coins.win} per una tappa rivinta, ${data.coins.loss} per una sconfitta. Una carta di cui hai già tutte le copie vale ${data.duplicate_coins} Monete.`),
    ];
  }

  function cardResults(cards, clickable = true) {
    return h('div', { class: 'cmp-reveal' }, cards.map((c, i) => h('div', { class: 'cmp-cell', style: `--i:${i}` },
      h('button', { type: 'button', class: 'cmp-card', 'aria-label': defs()[c.id].name, onclick: clickable && (() => ui.showCard(cards.map(x => defs()[x.id]), i, cardNote)) }, cardImage(c.id)),
      h('span', { class: `cmp-tag${c.new ? ' ok' : ''}` }, c.new ? 'Nuova' : c.coins ? `+${c.coins} Monete` : 'Altra copia'))));
  }

  const openPack = p => run(async () => {
    const out = await call('/pack/open', { pack_id: p.id });
    render();
    const left = profile.packs[p.id] || 0;
    dialog(p.name, cardResults(out.cards), left ? [button(`Aprine un altro (${left})`, () => openPack(p), 'primary')] : [], { wide: true });
  });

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
    const small = { class: `${ui.buttons.secondary} ${ui.buttons.small}` };
    const mine = !forBot && profile ? profile.decks : [];
    dialog(title, [
      mine.length ? h('h4', {}, 'I tuoi mazzi') : null,
      mine.map(d => {
        const ok = DeckRules.valid(d.cards);
        return deckRow(d.name, d.cards, ok ? speciesOf(d.cards) : 'Da sistemare', button('Usa', () => choose({ code: code(), deck_id: d.id }), 'secondary', { ...small, disabled: !ok }), ok ? '' : 'warn');
      }),
      h('h4', {}, 'Mazzi tematici'),
      decksData.themes.map(t => deckRow(t.name, t.cards, `${speciesOf(t.cards)}. ${t.plan}`, button('Usa', () => choose({ theme_id: t.id }), 'secondary', small))),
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
    box.replaceChildren();
    const info = state.mode === 'campaign' && state.campaign;
    if (!info) return;
    try { await loadData(); } catch (_) { return; }
    const stage = data.stages.find(s => s.id === info.stage_id), r = info.reward || {};
    if (!stage) return;
    const index = data.stages.indexOf(stage);
    // Un figlio nullo in replaceChildren diventerebbe la scritta «null»
    box.replaceChildren(...[
      h('h3', {}, r.won ? (r.first ? `Tappa superata: ${stage.name}` : stage.name) : `${stage.name}: da riprovare`),
      r.coins ? h('p', {}, 'Hai guadagnato ', coins(r.coins)) : null,
      r.packs && r.packs.length ? h('p', {}, `Da aprire: ${r.packs.map(packName).join(', ')}`) : null,
      r.cards && r.cards.length ? cardResults(r.cards, false) : null,
      r.won && r.first && index === data.stages.length - 1 ? h('p', {}, 'Hai finito la campagna. Le tappe si possono rigiocare per completare la collezione.') : null,
      h('div', { class: 'cmp-actions' }, button('Torna alla mappa', () => ui.toMap(), r.won ? 'primary' : 'secondary')),
    ].filter(Boolean));
  }

  function init(adapter) { ui = adapter; }

  return { init, open, back, pickDeck, seatDeck, showResult };
})();
