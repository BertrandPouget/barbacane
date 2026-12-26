/**
 * ledger.js — Il Registro: account facoltativo e statistiche sull'uso delle
 * carte (le proprie e quelle di tutti). Uguale nei due client, che passano a
 * Ledger.init un adattatore con ciò che fanno a modo loro (schermate, messaggi,
 * carta ingrandita). Stile in ledger.css.
 *
 * La sessione è un cookie che JavaScript non vede: chi è entrato lo dice
 * /account/me. Le statistiche si chiedono solo aprendo il Registro.
 */

'use strict';

const Ledger = (() => {
  // Sotto queste partite una percentuale di vittorie non vuol dire nulla
  const MIN_GAMES = { me: 5, all: 20 };
  const TYPES = [['', 'Tutte'], ['warrior', 'Guerrieri'], ['spell', 'Magie'], ['building', 'Costruzioni']];
  const SORTS = [['play', 'Più giocate'], ['win', 'Più vincenti'], ['wall', 'Più murate']];
  const OUTCOMES = { won: 'Vinta', lost: 'Persa', abandoned: 'Abbandonata', unfinished: 'Mai finita' };
  const CLAIM_KEY = 'barb_claim';

  let ui = null;                         // adattatore del client
  let body = null;
  let who = { account: null, google: false, mail: false };
  let whoReady = null;                   // promessa di /account/me
  let tab = 'me';
  let form = 'login';                    // ospite: login | register | forgot | reset
  let resetToken = null;
  let filter = '', sort = 'play';
  let data = {};                         // {me, all, matches}
  let shown = [];                        // carte dell'elenco, nell'ordine visto

  const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const btn = (label, attrs = '', kind = '') => `<button class="${ui.button(kind)}" ${attrs}>${label}</button>`;
  const times = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  async function call(path, payload) {
    const res = await fetch(path, payload === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const out = await res.json().catch(() => ({}));
    if (res.ok) return out;
    // Sessione scaduta altrove: si torna ospiti
    if (res.status === 401) { who.account = null; data = { all: data.all }; }
    throw new Error(typeof out.detail === 'string' ? out.detail : 'Il server non risponde: riprova.');
  }

  // ------------------------------------------------------------------
  // Avvio
  // ------------------------------------------------------------------

  function init(adapter) {
    ui = adapter;
    body = document.getElementById('ledger-body');
    body.addEventListener('click', onClick);
    body.addEventListener('submit', onSubmit);
    document.getElementById('ledger-back').addEventListener('click', () => { ui.tap(); ui.home(); });
    document.getElementById('btn-ledger').addEventListener('click', () => { ui.tap(); open(); });
    whoReady = call('/account/me').then(setWho).catch(() => {});
  }

  function setWho(next) {
    who = next;
    data = { all: data.all };
    // Il nome dell'account è quello proposto per giocare, se non ne è stato usato un altro
    if (who.account && !PlayerName.get()) useName(who.account.name);
  }

  function useName(name) {
    PlayerName.set(name);
    ui.nameInputs.forEach(id => { document.getElementById(id).value = name; });
  }

  /** Ritorno da Google e link arrivati per email: stanno dopo il #, che non
   *  finisce nei registri dei server. Da chiamare quando la home è a schermo. */
  async function openFromURL() {
    const m = /^#(conto|reset|verifica|registro)(?:=([\w-]+))?$/.exec(location.hash);
    if (!m) return;
    history.replaceState(null, '', location.pathname + location.search);
    await whoReady;
    if (m[1] === 'reset') { resetToken = m[2]; form = 'reset'; open('me'); return; }
    if (m[1] === 'verifica') {
      try {
        const next = await call('/account/verify', { token: m[2] });
        if (next.account) setWho(next);
        ui.toast('Email confermata');
      } catch (e) { ui.toast(e.message, 'error'); }
    } else if (m[1] === 'conto' && m[2] === 'ok' && who.account) {
      await signedIn();
    } else if (m[1] === 'registro') {
      if (!who.account) form = 'register';
    } else if (m[1] === 'conto') {
      ui.toast('Accesso con Google non riuscito', 'error');
    }
    open('me');
  }

  function open(where) {
    if (where) tab = where;
    ui.show();
    render();
    body.scrollTop = 0;
  }

  // ------------------------------------------------------------------
  // Accesso
  // ------------------------------------------------------------------

  /** Appena entrati: il nome per giocare, e la partita appena giocata da ospiti. */
  async function signedIn() {
    form = 'login';
    useName(who.account.name);
    const games = [];
    try { games.push(JSON.parse(sessionStorage.getItem(CLAIM_KEY))); } catch (_) {}
    const saved = SavedGame.load(true);
    if (saved && saved.mode !== 'tutorial') games.push({ game_id: saved.gameId, session_token: saved.token });
    const list = games.filter(g => g && g.game_id && g.session_token);
    let claimed = 0;
    if (list.length) {
      try { claimed = (await call('/stats/claim', { games: list })).claimed; } catch (_) {}
    }
    try { sessionStorage.removeItem(CLAIM_KEY); } catch (_) {}
    ui.toast(claimed ? 'Ecco il tuo Registro: c’è anche l’ultima partita' : `Ecco il tuo Registro, ${who.account.name}`);
  }

  async function onSubmit(e) {
    e.preventDefault();
    const f = e.target;
    const v = Object.fromEntries(new FormData(f));
    const go = f.querySelector('[type=submit]');
    const err = f.querySelector('.ldg-error');
    go.disabled = true;
    err.textContent = '';
    try {
      switch (f.dataset.form) {
        case 'login':
        case 'register':
        case 'reset':
          setWho(await call(`/account/${f.dataset.form}`, { ...v, token: resetToken || '' }));
          resetToken = null;
          await signedIn();
          break;
        case 'forgot':
          await call('/account/forgot', v);
          f.innerHTML = '<p class="ldg-lead">Se l’indirizzo ha un account, sta arrivando un’email con il link per scegliere una nuova password.</p>'
            + btn('Torna all’accesso', 'type="button" data-form="login"');
          return;
        case 'name':
          setWho(await call('/account/name', v));
          useName(who.account.name);
          ui.toast('Nome cambiato');
          break;
        case 'password':
          setWho(await call('/account/password', v));
          ui.toast('Password salvata: gli altri dispositivi dovranno rientrare');
          break;
        case 'delete':
          setWho(await call('/account/delete', v));
          tab = 'me';
          ui.toast('Account eliminato');
          break;
      }
      render();
    } catch (ex) {
      if (!who.account && ['name', 'password', 'delete'].includes(f.dataset.form)) { render(); return; }
      err.textContent = ex.message;
      go.disabled = false;
    }
  }

  async function onClick(e) {
    const t = e.target.closest('button');
    if (!t || (t.form && t.type === 'submit')) return;
    const d = t.dataset;
    ui.tap();
    if (d.tab) { tab = d.tab; render(); body.scrollTop = 0; }
    else if (d.form) { form = d.form; render(); }
    else if (d.type !== undefined) { filter = d.type; renderList(); }
    else if (d.sort) { sort = d.sort; renderList(); }
    else if (d.card) openCard(shown.includes(d.card) ? shown : [d.card], d.card);
    else if (d.act === 'google') location.href = `/auth/google/start?da=${ui.mobile ? 'm' : ''}`;
    else if (d.act === 'retry') render();
    else if (d.act === 'more') moreMatches(t);
    else if (d.act === 'logout') {
      try { setWho(await call('/account/logout', {})); tab = 'me'; form = 'login'; render(); } catch (ex) { ui.toast(ex.message, 'error'); }
    }
  }

  // ------------------------------------------------------------------
  // Pagine
  // ------------------------------------------------------------------

  let turn = 0;  // solo l'ultima pagina chiesta si disegna

  async function render() {
    const mine = ++turn;
    await whoReady;
    if (mine !== turn) return;
    if (!who.account && tab !== 'all') tab = 'me';
    const tabs = who.account
      ? [['me', 'Le mie carte'], ['matches', 'Partite'], ['all', 'Tutti'], ['account', 'Account']]
      : [['me', 'Accedi'], ['all', 'Le carte di tutti']];
    body.innerHTML = `<nav class="ldg-tabs">${tabs.map(([id, label]) =>
      `<button class="ldg-tab${id === tab ? ' on' : ''}" data-tab="${id}"${id === tab ? ' aria-current="page"' : ''}>${label}</button>`).join('')}</nav>`
      + '<div id="ldg-page" class="ldg-page"></div>';
    const page = document.getElementById('ldg-page');
    if (tab === 'me' && !who.account) { page.innerHTML = guestPage(); return; }
    if (tab === 'account') { page.innerHTML = accountPage(); return; }
    if (!data[tab]) {
      page.innerHTML = '<p class="ldg-note ldg-wait">Sfoglio il Registro…</p>';
      try {
        const got = await call({ me: '/stats/me', all: '/stats/cards', matches: '/stats/matches' }[tab]);
        if (mine !== turn) return;
        data[tab] = got;
      } catch (e) {
        if (mine !== turn) return;
        if (!who.account && tab !== 'all') { render(); return; }
        page.innerHTML = `<p class="ldg-note">${esc(e.message)}</p>${btn('Riprova', 'data-act="retry"')}`;
        return;
      }
    }
    page.innerHTML = tab === 'matches' ? matchesPage() : cardsPage(data[tab]);
    if (tab !== 'matches') renderList();
  }

  // ----- Ospite

  const field = (label, name, type, more = '') =>
    `<label class="ldg-field"><span>${label}</span><input name="${name}" type="${type}" ${more} required /></label>`;
  const EMAIL = field('Email', 'email', 'email', 'autocomplete="email" maxlength="254"');
  const newPassword = label => field(label, 'password', 'password', 'autocomplete="new-password" minlength="8" maxlength="128" placeholder="Almeno 8 caratteri"');
  const nameField = value => field('Nome', 'name', 'text', `autocomplete="nickname" maxlength="20" value="${esc(value)}"`);

  const FORMS = {
    login: ['Accedi', () => EMAIL + field('Password', 'password', 'password', 'autocomplete="current-password" maxlength="128"'), 'Entra'],
    register: ['Crea un account', () => nameField(PlayerName.get()) + EMAIL + newPassword('Password'), 'Crea l’account'],
    forgot: ['Password dimenticata', () => EMAIL, 'Manda il link'],
    reset: ['Nuova password', () => newPassword('Nuova password'), 'Salva ed entra'],
  };

  function guestPage() {
    const [title, fields, go] = FORMS[form];
    const other = form === 'login' ? ['register', 'Non hai un account? Creane uno'] : ['login', 'Hai già un account? Accedi'];
    const google = who.google && (form === 'login' || form === 'register')
      ? `<button type="button" class="${ui.button('')} ldg-google" data-act="google">${GOOGLE_G}<span>Continua con Google</span></button><p class="ldg-or">oppure</p>` : '';
    return `<p class="ldg-lead">Con un account il Registro segna le tue partite: quali carte giochi, quali finiscono nei Muri, con quali vinci. Per giocare non serve.</p>
      <section class="ldg-panel menu-frame"><h2>${title}</h2>${google}
        <form data-form="${form}">${fields()}<p class="ldg-error" role="alert"></p>${btn(go, 'type="submit"', 'gold')}</form>
        ${form === 'login' && who.mail ? '<button class="ldg-link" data-form="forgot">Password dimenticata?</button>' : ''}
        <button class="ldg-link" data-form="${other[0]}">${other[1]}</button>
      </section>${PRIVACY}`;
  }

  // ----- Account

  function accountPage() {
    const a = who.account;
    const access = [a.has_password && 'password', a.has_google && 'Google'].filter(Boolean).join(' e ');
    return `<section class="ldg-panel menu-frame"><h2>${esc(a.name)}</h2>
        <p class="ldg-note">${esc(a.email)}${a.email_verified ? '' : ' (non ancora confermata)'}<br>Accesso con ${access}</p>
        <form data-form="name">${nameField(a.name)}<p class="ldg-error" role="alert"></p>${btn('Cambia nome', 'type="submit"')}</form>
        ${btn('Esci', 'type="button" data-act="logout"')}
        <details><summary>${a.has_password ? 'Cambia la password' : 'Aggiungi una password'}</summary>
          <form data-form="password">${a.has_password ? field('Password attuale', 'current', 'password', 'autocomplete="current-password"') : ''}
            ${newPassword('Nuova password')}<p class="ldg-error" role="alert"></p>${btn('Salva', 'type="submit"', 'gold')}</form></details>
        <details><summary>Elimina l’account</summary>
          <form data-form="delete"><p class="ldg-note">Spariscono email, nome e le tue statistiche, per sempre. Le partite restano senza nome tra i numeri di tutti.</p>
            ${a.has_password ? field('Password', 'password', 'password', 'autocomplete="current-password"') : ''}
            <p class="ldg-error" role="alert"></p>${btn('Elimina per sempre', 'type="submit"', 'red')}</form></details>
      </section>${PRIVACY}`;
  }

  const PRIVACY = `<details class="ldg-privacy"><summary>Che cosa viene salvato</summary>
    <p>Di ogni partita: chi ha vinto, quanti turni è durata e quante volte ognuno ha pescato, giocato o murato ogni carta. Serve a bilanciare il gioco e, a chi ha un account, a riempire il Registro.</p>
    <p>Dell’account: il nome, l’email e un’impronta della password, da cui la password non si può ricavare. Chi entra con Google non ha bisogno di una password. Un solo cookie, per restare collegati.</p>
    <p>Eliminando l’account si cancellano i suoi dati; le partite restano senza nome.</p></details>`;

  // ----- Carte

  const defs = () => ui.defs();
  const count = (stats, id, key) => ((stats.cards[id] || {})[key]) || 0;

  function cardsPage(s) {
    const mineTab = tab === 'me';
    if (!s.games) {
      return `<p class="ldg-lead">${mineTab ? 'Il Registro è ancora bianco: si riempie alla fine della prima partita.' : 'Ancora nessuna partita nel Registro.'}</p>`;
    }
    const figures = mineTab
      ? [[s.games, s.games === 1 ? 'partita' : 'partite'], [s.wins, s.wins === 1 ? 'vittoria' : 'vittorie'], [s.played, 'carte giocate'], [s.walls, 'Muri posati']]
      : [[s.played, 'carte giocate'], [s.walls, 'Muri posati']];
    return `<div class="ldg-figures">${figures.map(([n, label]) =>
      `<div class="ldg-figure"><b>${n.toLocaleString('it-IT')}</b><span>${label}</span></div>`).join('')}</div>
      ${topCards(s)}
      <div class="ldg-tools"><div class="ldg-chips" id="ldg-types"></div><div class="ldg-chips" id="ldg-sorts"></div></div>
      <p class="ldg-note" id="ldg-how"></p><ol class="ldg-list" id="ldg-list"></ol><p class="ldg-note" id="ldg-never"></p>`;
  }

  /** Tre carte a ventaglio: la più giocata, la più vincente, la più murata. */
  function topCards(s) {
    const taken = new Set();
    const picks = [['win', 'La più vincente'], ['play', 'La più giocata'], ['wall', 'La più murata']]
      .sort((a, b) => (a[0] === 'play' ? -1 : b[0] === 'play' ? 1 : 0))
      .map(([key, label]) => {
        const id = ranked(s, key, '').filter(c => value(s, key, c) > 0).find(c => !taken.has(c));
        if (id) taken.add(id);
        return id && { key, id, label };
      }).filter(Boolean);
    if (!picks.length) return '';
    // Al centro, davanti, la più giocata
    const order = picks.length === 3 ? [picks[1], picks[0], picks[2]] : picks;
    return `<div class="ldg-top n${order.length}">${order.map(p => {
      const def = defs()[p.id];
      return `<button class="ldg-top-card${p.key === 'play' ? ' first' : ''}" data-card="${p.id}">
        <img data-preview="${p.id}" src="${CardArt.imageUrl('preview', p.id)}" alt="${esc(def.name)}" draggable="false" />
        <span class="ldg-ribbon">${p.label}</span><small>${valueText(s, p.key, p.id)}</small></button>`;
    }).join('')}</div>`;
  }

  /** Il numero per cui si ordina; null se le partite sono troppo poche. */
  function value(s, key, id) {
    if (key === 'play') return count(s, id, 'play_g') / s.games;
    if (key === 'wall') return count(s, id, 'walls');
    const g = count(s, id, 'play_g');
    return g >= MIN_GAMES[tab] ? count(s, id, 'play_w') / g : null;
  }

  function valueText(s, key, id) {
    if (key === 'wall') return times(count(s, id, 'walls'), 'volta', 'volte');
    const g = count(s, id, 'play_g');
    if (key === 'play') return tab === 'me' ? `${g} su ${times(s.games, 'partita', 'partite')}` : `${Math.round(100 * g / s.games)}% delle partite`;
    return g < MIN_GAMES[tab] ? 'Ancora poche partite' : `${Math.round(100 * count(s, id, 'play_w') / g)}% di vittorie`;
  }

  function ranked(s, key, type) {
    const all = defs();
    return Object.keys(s.cards).filter(id => all[id] && (!type || all[id].type === type))
      .sort((a, b) => (value(s, key, b) ?? -1) - (value(s, key, a) ?? -1)
        || count(s, b, 'play_g') - count(s, a, 'play_g') || all[a].name.localeCompare(all[b].name));
  }

  function renderList() {
    const s = data[tab];
    if (!s || !document.getElementById('ldg-list')) return;
    const chips = (list, on, attr) => list.map(([id, label]) =>
      `<button class="ldg-chip${id === on ? ' on' : ''}" data-${attr}="${id}" aria-pressed="${id === on}">${label}</button>`).join('');
    document.getElementById('ldg-types').innerHTML = chips(TYPES, filter, 'type');
    document.getElementById('ldg-sorts').innerHTML = chips(SORTS, sort, 'sort');
    const mean = s.wins / s.games;
    document.getElementById('ldg-how').innerHTML = {
      play: tab === 'me' ? 'In quante delle tue partite hai giocato ogni carta.' : 'Quanto spesso ogni carta viene giocata, sul totale dei giocatori al tavolo.',
      win: `Quante partite vince chi gioca la carta. <i class="ldg-tick"></i> ${tab === 'me' ? 'la tua media' : 'la media di tutti'}: ${Math.round(100 * mean)}%.`,
      wall: 'Quante volte ogni carta è finita in un Bastione, coperta.',
    }[sort];
    shown = ranked(s, sort, filter).filter(id => (sort === 'wall' ? count(s, id, 'walls') : count(s, id, 'play_g')) > 0);
    const top = sort === 'wall' ? Math.max(1, ...shown.map(id => value(s, 'wall', id))) : 1;
    document.getElementById('ldg-list').innerHTML = shown.map((id, i) => {
      const def = defs()[id];
      const v = value(s, sort, id);
      return `<li><button class="ldg-row ${def.type}" data-card="${id}">
        <span class="ldg-place">${i + 1}</span>
        <span class="ldg-art"><img src="${CardArt.miniUrl(id)}" alt="" loading="lazy" draggable="false" /></span>
        <span class="ldg-name">${esc(def.name)}</span>
        <span class="ldg-value">${valueText(s, sort, id)}</span>
        <span class="ldg-bar">${v === null ? '' : `<i style="width:${(100 * v / top).toFixed(1)}%"></i>`}${sort === 'win' && v !== null ? `<b style="left:${(100 * mean).toFixed(1)}%"></b>` : ''}</span>
      </button></li>`;
    }).join('') || '<li class="ldg-note">Niente da mostrare qui, per ora.</li>';
    const never = Object.values(defs()).filter(c => (!filter || c.type === filter) && !count(s, c.id, 'play_g')).map(c => c.name).sort();
    document.getElementById('ldg-never').textContent = sort === 'play' && never.length && shown.length > never.length ? `Mai giocate: ${never.join(', ')}.` : '';
  }

  /** Riassunto sotto la carta ingrandita. */
  function cardNote(id) {
    const line = (label, s, min) => {
      const c = s && s.cards[id];
      if (!c || !c.play_g) return s && s.games ? `${label}: mai giocata` : '';
      const win = c.play_g >= min ? `, vince il ${Math.round(100 * (c.play_w || 0) / c.play_g)}%` : '';
      return `${label}: giocata nel ${Math.round(100 * c.play_g / s.games)}% delle partite${win}`;
    };
    return [line('Tu', data.me, MIN_GAMES.me), line('Tutti', data.all, MIN_GAMES.all)].filter(Boolean).join('\n');
  }

  async function openCard(list, id) {
    if (!data.all) { try { data.all = await call('/stats/cards'); } catch (_) {} }
    const show = i => ui.openCard(defs()[list[i]], cardNote(list[i]), { idx: i, total: list.length },
      i > 0 ? () => show(i - 1) : null, i < list.length - 1 ? () => show(i + 1) : null);
    show(list.indexOf(id));
  }

  // ----- Partite

  const when = iso => new Date(iso).toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' });

  function matchesPage() {
    const { matches, more } = data.matches;
    if (!matches.length) return '<p class="ldg-lead">Qui finiranno le partite che giochi mentre sei nel tuo account.</p>';
    return `<ol class="ldg-list ldg-matches">${matches.map(m => `<li class="ldg-match ${m.outcome}">
        <span class="ldg-ribbon">${OUTCOMES[m.outcome]}</span>
        <span class="ldg-foes">contro ${m.opponents.map(o => esc(o.name) + (o.bot ? ' <small>(Bot)</small>' : '')).join(', ')}</span>
        <small class="ldg-when">${when(m.ended_at)} · ${times(m.turns, 'turno', 'turni')}</small>
        <span class="ldg-played">${m.top.filter(id => defs()[id]).map(id =>
          `<button data-card="${id}" class="ldg-art ${defs()[id].type}" title="${esc(defs()[id].name)}" aria-label="${esc(defs()[id].name)}"><img src="${CardArt.miniUrl(id)}" alt="" loading="lazy" draggable="false" /></button>`).join('')}</span>
      </li>`).join('')}</ol>${more ? btn('Partite precedenti', 'data-act="more"') : ''}`;
  }

  async function moreMatches(button) {
    button.disabled = true;
    const old = data.matches.matches;
    try {
      const next = await call(`/stats/matches?before=${encodeURIComponent(old[old.length - 1].ended_at)}`);
      data.matches = { matches: old.concat(next.matches), more: next.more };
      if (tab === 'matches') document.getElementById('ldg-page').innerHTML = matchesPage();
    } catch (e) { ui.toast(e.message, 'error'); button.disabled = false; }
  }

  // ------------------------------------------------------------------
  // Fine partita
  // ------------------------------------------------------------------

  /** Riga sotto la classifica: la partita è nel Registro, o ci può entrare
   *  (il suo token resta in questa scheda finché non si entra). */
  function gameOver({ gameId, token, tutorial }) {
    const box = document.getElementById('gameover-ledger');
    box.innerHTML = '';
    if (who.account) data = {};
    if (tutorial || !gameId) return;
    if (!who.account) {
      try { sessionStorage.setItem(CLAIM_KEY, JSON.stringify({ game_id: gameId, session_token: token })); } catch (_) {}
    }
    const link = document.createElement('button');
    link.className = 'ldg-link';
    link.textContent = who.account ? 'Le tue carte nel Registro' : 'Segna questa partita nel tuo Registro';
    link.addEventListener('click', () => { ui.tap(); if (!who.account) form = 'register'; ui.leaveGame(() => open('me')); });
    box.appendChild(link);
  }

  const GOOGLE_G = '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';

  return { init, open, openFromURL, gameOver };
})();
