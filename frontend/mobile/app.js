/**
 * app.js — Logica del client mobile di Barbacane (modulo Mob).
 * Parla lo stesso protocollo del client desktop (server/routes.py),
 * ma con interazioni ripensate per il touch: bottom sheet, dock contestuale,
 * campo a 4 tasselli (le mie Regioni) da toccare per rivelare.
 */

'use strict';

const Mob = (() => {

  // ---------------------------------------------------------------------------
  // Stato locale
  // ---------------------------------------------------------------------------

  let sessionToken = null;
  let myPlayerId = null;
  let lobbyCode = null;
  let gameId = null;
  let isCreator = false;
  let currentState = null;

  let cardDefs = {};
  let instanceMap = {};

  // Modalità muri
  // Carte girate col doppio tocco: trascinate in un Bastione diventano Muri
  // (ognuna subito, vedi startFlippedWallDrag)
  const wallFlips = new Set();

  // Timer
  let timerInterval = null;
  let timerSecondsLeft = 0;

  let lobbyPollTimer = null;
  let goToMultiPage = () => {};  // pagina di Crea partita / Unisciti (setupPager)
  let _lastTurnPlayer = null;

  // True mentre stiamo abbandonando la partita: ignora gli update in arrivo
  let leavingGame = false;

  // Orda di Evelyn: base_card_id della Magia da rigiocare. Finché è valorizzato,
  // le sendAction('play_spell') diventano 'recast_spell' (stessa UI di targeting).
  let recastPending = null;

  // True dopo la prima registrazione degli handler WS.on: connectGameWS()
  // viene richiamata a ogni nuova partita/tutorial, ma gli handler vanno
  // registrati una sola volta per tutta la vita della pagina (altrimenti si
  // accumulano e ogni evento viene gestito più volte).
  let wsHandlersBound = false;

  // ---------------------------------------------------------------------------
  // Stato Tutorial
  // ---------------------------------------------------------------------------

  let isTutorial = false;
  let tutorialCompletedShown = false;
  let tutorialCardsRead = new Set();  // carte già spiegate (base_card_id)

  // Cronaca: id dell'ultima voce già mostrata (le successive sono "nuove")
  let chronicleSeenId = 0;
  // Rivincita proposta da un altro giocatore (messaggio WS rematch_offer)
  let rematchOffer = null;
  // Codice lobby arrivato con un link d'invito (?join=BARB-XXXX)
  let pendingJoinCode = null;

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------

  async function init() {
    Sparks.init({
      sizeFactor: 0.42, density: 2.5,
      // Neve di dicembre: più rada, lenta, trasparente e chiara che sul desktop.
      snow: { density: 1.4, speed: 0.5, alpha: 0.6,
              ramp: [[0, [185, 190, 198]], [0.5, [220, 224, 230]], [1, [250, 252, 255]]] },
    });
    BgMusic.init();
    pendingJoinCode = Invite.takeFromURL();
    await loadCardDefs();
    bindLobbyUI();
    bindCampaign();
    bindGameChrome();
    Spotlight.keepVisible(['tb-leave']);  // nel tutorial «Esci» resta scoperto
    ['in-create-name', 'in-join-name'].forEach(id => { $(id).value = PlayerName.get(); });
    const resumed = await tryResume();
    if (!resumed) {
      showHome();
      refreshResumeButton();
      // Da una tappa finita si torna alla mappa: la pagina si ricarica (vedi toMap)
      let toMap = false;
      try { toMap = !!sessionStorage.getItem('barb_to_map'); sessionStorage.removeItem('barb_to_map'); } catch (_) {}
      if (toMap) Campaign.open();
    }
  }

  // Campagna e mazzi personali: le schermate sono in shared/campaign.js
  function bindCampaign() {
    Campaign.init({
      buttons: { primary: 'mbtn mbtn-gold', secondary: 'mbtn', small: 'cmp-btn-small' },
      defs: () => cardDefs,
      sorted: catalogDefs,
      body: () => $('campaign-body'),
      title: text => { $('camp-title').textContent = text; },
      show: () => Screens.show('campaign'),
      // Sul telefono le finestre della campagna salgono dal basso come tutti gli sheet
      sheet: (box, close) => Sheet.bindDrag(box, { scrollers: () => [box.querySelector('.cmp-dialog-body')], close }),
      home: () => { Screens.show('lobby'); refreshResumeButton(); },
      toMap: () => {
        try { sessionStorage.setItem('barb_to_map', '1'); } catch (_) {}
        location.href = '/m';
      },
      toast: (text, type) => Toast.show(text, type),
      confirm: (title, text, onYes) => Sheet.confirm(title, Chronicle.escapeHTML(text), onYes),
      playerName: () => PlayerName.get(),
      showCard: showListedCard,
      enter: res => {
        sessionToken = res.session_token;
        myPlayerId = res.player_id;
        gameId = res.game_id;
        lobbyCode = null;
        isCreator = false;
        isTutorial = false;
        enterGame(res.state);
      },
    });
    $('btn-campaign').addEventListener('click', () => { haptic(); Campaign.open(); });
    $('camp-back').addEventListener('click', () => { haptic(); Campaign.back(); });
    document.querySelectorAll('.wait-deck-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!isCreator) return;
        haptic();
        editLobby('/lobby/personal_decks', { personal_decks: !!btn.dataset.decks });
      });
    });
  }

  function showListedCard(list, idx, noteOf = null) {
    haptic();
    showCardNavSheet({
      title: '', def: list[idx], ctx: {}, note: noteOf ? noteOf(list[idx]) : '',
      pos: { idx, total: list.length },
      onPrev: idx > 0 ? () => showListedCard(list, idx - 1, noteOf) : null,
      onNext: idx < list.length - 1 ? () => showListedCard(list, idx + 1, noteOf) : null,
    });
  }

  // Apertura: la home, con le voci che compaiono dal basso; un invito apre
  // subito «Unisciti»
  function showHome() {
    $('scr-lobby').querySelector('.lobby-scroll').classList.add('reveal');
    Screens.show('lobby');
    if (pendingJoinCode) openJoinFromInvite();
  }

  async function loadCardDefs() {
    try {
      const res = await fetch('/assets/data/cards.json');
      const data = await res.json();
      [...data.warriors, ...data.spells, ...data.buildings].forEach(c => { cardDefs[c.id] = c; });
      Object.values(cardDefs).forEach(c => {
        for (let i = 1; i <= c.copies; i++) instanceMap[`${c.id}_${i}`] = c.id;
      });
    } catch (e) {
      console.error('Impossibile caricare cards.json', e);
    }
  }

  function getCardDef(instanceId) {
    if (!instanceId) return null;
    const baseId = instanceMap[instanceId] || String(instanceId).replace(/_\d+$/, '');
    return cardDefs[baseId] || null;
  }

  function cardName(baseId) {
    return (cardDefs[baseId] && cardDefs[baseId].name) || baseId;
  }

  // ---------------------------------------------------------------------------
  // Sessione persistente (i browser mobile chiudono le tab spesso)
  // ---------------------------------------------------------------------------

  function saveSession() {
    if (!gameId || !sessionToken) return;
    const mode = isTutorial ? 'tutorial' : (currentState && currentState.mode) || null;
    SavedGame.save({ gameId, token: sessionToken, playerId: myPlayerId, lobbyCode, mode });
  }

  function clearSession() { SavedGame.clear(); }

  async function tryResume() {
    // ?resume=GAMEID.TOKEN (utile anche per riaprire una partita da link)
    const qs = new URLSearchParams(location.search);
    let saved = null;
    if (qs.has('resume')) {
      const raw = qs.get('resume');
      const dot = raw.indexOf('.');
      if (dot > 0) saved = { gameId: raw.slice(0, dot), token: raw.slice(dot + 1), playerId: null };
    }
    return resumeFrom(saved || SavedGame.load(false));
  }

  async function resumeFrom(saved) {
    const state = await SavedGame.check(saved);
    if (!state) return false;
    const mine = state.players.find(p => p.hand !== null && p.hand !== undefined);
    sessionToken = saved.token;
    myPlayerId = saved.playerId || mine.id;
    gameId = saved.gameId;
    lobbyCode = saved.lobbyCode || null;
    isTutorial = !!state.tutorial;
    tutorialCompletedShown = false;
    enterGame(state);
    return true;
  }

  // Carte della home: tenendo premuto e scorrendo il dito, si alza la carta che
  // sta sotto (classe .pressed); lasciandola dopo averlo spostato su un'altra
  // carta, si sceglie quella. Un tocco veloce resta un clic normale, senza
  // alzare la carta (si alzerebbe e riabbasserebbe di colpo): si alza solo
  // tenendo premuto un attimo o scorrendo.
  function bindHomeSlide() {
    const wrap = $('home-modes');
    let pressed = null, moved = false, holdTimer = null;
    const cardAt = t => {
      const hit = document.elementFromPoint(t.clientX, t.clientY);
      return hit ? hit.closest('#home-modes .home-card') : null;
    };
    const press = card => {
      if (card === pressed) return;
      if (pressed) pressed.classList.remove('pressed');
      pressed = card;
      if (card) card.classList.add('pressed');
    };
    wrap.addEventListener('touchstart', e => {
      moved = false;
      const card = cardAt(e.touches[0]);
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => press(card), 120);
    }, { passive: true });
    wrap.addEventListener('touchmove', e => {
      const card = cardAt(e.touches[0]);
      clearTimeout(holdTimer);
      if (card === pressed) return;
      moved = true;
      press(card);
      if (card) haptic(4);
    }, { passive: true });
    wrap.addEventListener('touchend', e => {
      clearTimeout(holdTimer);
      const card = pressed;
      press(null);
      // Il clic sintetico andrebbe alla carta di partenza: si sceglie quella sotto il dito
      if (moved && card) { e.preventDefault(); card.click(); }
    });
    wrap.addEventListener('touchcancel', () => { clearTimeout(holdTimer); press(null); });
  }

  /** Mostra in home il pulsante "Riprendi la partita" se ce n'è una in corso (tutorial esclusi). */
  async function refreshResumeButton() {
    const btn = $('btn-resume');
    const saved = SavedGame.load(true);
    const state = saved && saved.mode !== 'tutorial' ? await SavedGame.check(saved) : null;
    btn.hidden = !state || !!state.tutorial;
    if (btn.hidden) return;
    const others = state.players.filter(p => p.hand === null || p.hand === undefined).map(p => p.name);
    const kind = state.mode === 'practice' ? 'Giocatore singolo · ' : state.mode === 'campaign' ? 'Campagna · ' : '';
    $('btn-resume-sub').textContent = `${kind}Turno ${state.turn} · contro ${others.join(', ')}`;
  }

  // Link d'invito: si apre "Unisciti" con il codice già inserito
  function openJoinFromInvite() {
    const code = pendingJoinCode;
    pendingJoinCode = null;
    Screens.show('multi');
    goToMultiPage(1, false);  // Unisciti
    $('in-join-code').value = code;
    Toast.show(`Invito alla lobby ${code}: scegli il tuo nome ed entra`);
  }

  async function shareInvite() {
    const code = $('wait-code-text').textContent.trim();
    const url = Invite.link(code);
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Barbacane', text: Invite.TEXT, url });
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;  // condivisione annullata
      }
    }
    const done = () => Toast.show('Link d\'invito copiato', 'success');
    const text = Invite.message(code);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => Toast.show(text));
    } else {
      Toast.show(text);
    }
  }

  // Pagine che scorrono di lato, una alla volta (home, Crea partita /
  // Unisciti): i pallini sotto indicano la pagina e toccandoli ci si sposta.
  // Restituisce goTo(i, smooth) per spostarsi da codice.
  function setupPager(strip, dotsBox) {
    const pages = [...strip.children];
    const dots = [...dotsBox.children];
    let current = 0;
    const step = () => pages[1].offsetLeft - pages[0].offsetLeft;
    const goTo = (i, smooth = true) =>
      strip.scrollTo({ left: i * step(), behavior: smooth ? 'smooth' : 'auto' });

    strip.addEventListener('scroll', () => {
      const i = Math.max(0, Math.min(pages.length - 1, Math.round(strip.scrollLeft / step())));
      if (i === current) return;
      current = i;
      dots.forEach((d, j) => d.classList.toggle('on', j === i));
    }, { passive: true });
    dots.forEach((d, i) => d.addEventListener('click', () => goTo(i)));
    return goTo;
  }

  // ---------------------------------------------------------------------------
  // Lobby
  // ---------------------------------------------------------------------------

  function bindLobbyUI() {
    // Crea partita / Unisciti
    goToMultiPage = setupPager($('multi-pager'), $('multi-dots'));

    $('btn-create').addEventListener('click', onCreateLobby);
    // Timer del turno: l'interruttore mostra i secondi al posto di «Nessun limite»
    $('in-create-timer-on').addEventListener('change', () => {
      haptic();
      $('in-create-timer-box').classList.toggle('on', $('in-create-timer-on').checked);
    });
    document.querySelector('#in-create-timer-box .timer-off').addEventListener('click', () => {
      $('in-create-timer-on').checked = true;
      $('in-create-timer-on').dispatchEvent(new Event('change'));
    });
    // Freccette: ±30 secondi, da 30 a 600
    const timerSteps = document.querySelectorAll('#in-create-timer-box .timer-step');
    const syncTimerSteps = () => {
      const v = parseInt($('in-create-timer').textContent, 10);
      timerSteps.forEach(b => { b.disabled = Number(b.dataset.step) < 0 ? v <= 30 : v >= 600; });
    };
    timerSteps.forEach(b => b.addEventListener('click', () => {
      haptic();
      const v = parseInt($('in-create-timer').textContent, 10) + Number(b.dataset.step);
      $('in-create-timer').textContent = Math.min(600, Math.max(30, v));
      syncTimerSteps();
    }));
    syncTimerSteps();
    $('btn-join').addEventListener('click', onJoinLobby);
    $('btn-start').addEventListener('click', onStartGame);
    document.querySelectorAll('.wait-diff-btn').forEach(btn => {
      btn.addEventListener('click', () => { haptic(); editLobby('/lobby/bot_difficulty', { difficulty: btn.dataset.diff }); });
    });
    $('in-join-code').addEventListener('input', e => { e.target.value = e.target.value.toUpperCase(); });
    $('wait-code').addEventListener('click', copyLobbyCode);
    $('btn-share-invite').addEventListener('click', () => { haptic(); shareInvite(); });
    $('btn-resume').addEventListener('click', async () => {
      haptic();
      if (!(await resumeFrom(SavedGame.load(true)))) {
        Toast.show('La partita non è più disponibile', 'error');
        refreshResumeButton();
      }
    });
    $('btn-rematch').addEventListener('click', () => { haptic(); onRematchClick(); });
    $('btn-over-log').addEventListener('click', () => { haptic(); openLogSheet(); });
    $('over-scores').addEventListener('click', () => { haptic(); openStatsSheet(); });

    // Catalogo carte
    $('btn-catalog').addEventListener('click', () => openCatalog());
    $('tb-catalog').addEventListener('click', () => openCatalog(true));
    $('cat-back').addEventListener('click', closeCatalog);

    // Tutorial
    $('btn-tutorial').addEventListener('click', startTutorial);
    $('tutorial-panel-prev').addEventListener('click', (e) => {
      haptic();
      // Schema della Battaglia aperto: si torna al passo senza attaccare
      if (tutorialBattlePreview) { tutorialBattlePreview = null; updateTutorialUI(currentState); return; }
      // Disabilitato fino al passo successivo: un doppio tocco tornerebbe indietro due volte.
      e.currentTarget.disabled = true;
      sendAction('tutorial_prev', {});
    });
    $('tutorial-panel-next').addEventListener('click', (e) => {
      haptic();
      // Fine tutorial: si torna al menu senza ricaricare la pagina, che
      // interromperebbe la musica (il browser non la fa ripartire da solo).
      if (tutorialCompletedShown) { exitTutorial(); return; }
      // Disabilitato fino al passo successivo: un doppio tocco salterebbe un passo.
      e.currentTarget.disabled = true;
      // Schema della Battaglia aperto: «Attacca →» manda l'attacco scelto
      if (tutorialBattlePreview) {
        const params = tutorialBattlePreview;
        tutorialBattlePreview = null;
        tutorialBattleConfirmed = true;
        sendAction('battle', params);
        return;
      }
      sendAction('tutorial_next', {});
    });

    bindHomeSlide();

    // Sfida un Bot
    $('btn-mode-play').addEventListener('click', () => { haptic(); Screens.show('multi'); });
    $('multi-back').addEventListener('click', () => { haptic(); Screens.show('lobby'); });
    $('wait-back').addEventListener('click', () => { haptic(); leaveWaitingRoom(); });
    $('bot-diff-back').addEventListener('click', () => { haptic(); Screens.show('lobby'); });
    document.querySelectorAll('.bot-count-btn').forEach(btn => {
      btn.addEventListener('click', () => { haptic(); selectBotCount(parseInt(btn.dataset.bots, 10)); });
    });
    document.querySelectorAll('.difficulty-card').forEach(card => {
      card.addEventListener('click', () => { haptic(); startPracticeGame(card.dataset.difficulty); });
    });
  }

  // ---------------------------------------------------------------------------
  // Partita di pratica contro 1–3 Bot (partita reale, non scriptata)
  // ---------------------------------------------------------------------------

  let practiceBotCount = 1;

  function selectBotCount(n) {
    practiceBotCount = n;
    document.querySelectorAll('.bot-count-btn').forEach(btn => {
      const on = parseInt(btn.dataset.bots, 10) === n;
      btn.classList.toggle('selected', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    document.querySelector('.bot-count-hint').textContent = `Partita da ${n + 1} giocatori`;
  }

  async function startPracticeGame(difficulty) {
    try {
      const res = await api('/practice/start', { player_name: 'Giocatore', difficulty, num_bots: practiceBotCount });
      sessionToken = res.session_token;
      myPlayerId = res.player_id;
      gameId = res.game_id;
      lobbyCode = null;
      isCreator = false;
      isTutorial = false;
      saveSession();
      enterGame(res.state);
    } catch (e) {
      Toast.show(e.message, 'error');
    }
  }

  // ---------------------------------------------------------------------------
  // Tutorial — avvio e uscita
  // ---------------------------------------------------------------------------

  async function startTutorial() {
    haptic();
    try {
      const res = await api('/tutorial/start', { player_name: 'Giocatore' });
      sessionToken = res.session_token;
      myPlayerId = res.player_id;
      gameId = res.game_id;
      lobbyCode = null;
      isTutorial = true;
      tutorialCompletedShown = false;
      tutorialCardsRead = new Set();
      saveSession();
      enterGame(res.state);
    } catch (e) {
      Toast.show(e.message, 'error');
    }
  }

  function exitTutorial() {
    haptic();
    recastPending = null;
    WS.disconnect();
    stopLocalTimer();
    Sheet.close(true);
    hideTutorialStep();
    if (stopCardReading) stopCardReading();
    clearSession();
    leavingGame = false;
    currentState = null;
    gameId = null;
    sessionToken = null;
    myPlayerId = null;
    isTutorial = false;
    Screens.show('lobby');
  }

  // ---------------------------------------------------------------------------
  // Tutorial — occhio di bue sul campo e pannello dei passi
  // ---------------------------------------------------------------------------

  // Tutto lo schermo si scurisce tranne le zone degli obiettivi ancora da fare
  // (spotlight.js); il pannello si piazza accanto e mostra il testo del passo,
  // il commento all'ultima mossa e la lista degli obiettivi. Il passo arriva
  // già pronto dal server (state.tutorial.step).
  // Testo sotto l'obiettivo corrente già mostrato: la lista si ricostruisce a
  // ogni aggiornamento (es. «Avanza Fase» premuto due volte), e il testo si
  // anima solo quando cambia, altrimenti sembra nuovo e da rileggere
  let lastGoalText = null;

  function goalText(lead) {
    const p = el('div', { className: 'tut-goal-text' }, [lead]);
    if (lead === lastGoalText) p.style.animation = 'none';
    lastGoalText = lead;
    return p;
  }

  function showTutorialStep(state) {
    const step = state.tutorial.step;
    const panel = $('tutorial-panel');
    $('tutorial-panel-progress').textContent = step.number ? `${step.number} di ${step.total}` : '';
    $('tutorial-panel-title').textContent = step.title || '';
    // Passo di spiegazione: solo il testo. Passo con obiettivi: la lista, e
    // sotto l'obiettivo da fare ora il suo testo (all'inizio quello del passo,
    // poi il commento all'ultima mossa); quelli fatti sono spuntati, i
    // successivi attenuati.
    const text = $('tutorial-panel-text');
    const stepText = step.text_mobile || step.text;
    text.textContent = step.goals.length ? '' : (stepText || '');
    text.hidden = !text.textContent;
    // Lo schema della Battaglia compare solo all'attacco (_previewTutorialBattle)
    $('tutorial-panel-diagram').hidden = true;
    const goals = $('tutorial-panel-goals');
    goals.innerHTML = '';
    const current = step.goals.findIndex(g => !g.done);
    const lead = step.goals.some(g => g.done) ? step.feedback : stepText;
    step.goals.forEach((g, i) => goals.appendChild(el('li', {
      className: g.done ? 'done' : i === current ? 'current' : 'todo',
    }, [
      el('span', {}, [g.label]),
      i === current && lead ? goalText(lead) : null,
    ])));
    goals.hidden = !step.goals.length;
    const nextBtn = $('tutorial-panel-next');
    nextBtn.textContent = '›';
    nextBtn.classList.add('tut-arrow');
    nextBtn.hidden = step.goals.length > 0;
    nextBtn.disabled = false;
    // «← Indietro» solo verso un passo di spiegazione, mai a prima di una mossa giocata
    $('tutorial-panel-prev').hidden = !state.tutorial.can_go_back;
    $('tutorial-panel-prev').disabled = false;
    // Quando c'è una mossa da fare il pannello è compatto. Il posto lo sceglie
    // spotlight.js: al centro, finché non copre le zone evidenziate né le
    // informazioni importanti di TUTORIAL_AVOID
    const acting = step.goals.length > 0;
    const ids = step.highlight_mobile && step.highlight_mobile.length ? step.highlight_mobile : step.highlight;
    panel.classList.toggle('tut-panel-top', acting);
    panel.hidden = false;
    Spotlight.show(ids || [], panel, { center: !!step.panel_center, avoid: TUTORIAL_AVOID, preferCenter: true });
  }

  // Cosa il pannello del tutorial evita di coprire, oltre alle zone evidenziate:
  // avversari, cronaca e Regioni del campo (le mie e quelle del Manichino, di
  // fronte); ancora di più l'intestazione, le carte in mano e, sopra tutto,
  // Vite, Azioni, Mana e i pulsanti sotto il campo
  const TUTORIAL_AVOID = [
    '#opp-rail .opp-label', '#ticker', '#fld-vanguard', '#tw-village', '#tw-left', '#tw-right',
    '#opp-bl', '#opp-br', '#opp-vl', '#opp-tl',
    ['#topbar', 3], ['#hand .card', 3], ['#dock', 3],
    ['#statusbar > *', 20], ['#dock .dk-btn', 20],
  ];

  // Fine tutorial: stesso pannello, centrato a schermo spento, con un solo
  // pulsante per tornare al menu.
  function showTutorialCompleted(outro) {
    $('tutorial-panel-progress').textContent = '';
    $('tutorial-panel-title').textContent = (outro && outro.title) || 'Tutorial completato!';
    $('tutorial-panel-text').textContent = (outro && outro.text) || '';
    $('tutorial-panel-text').hidden = false;
    const nextBtn = $('tutorial-panel-next');
    nextBtn.textContent = 'Torna al menu ›';
    nextBtn.classList.remove('tut-arrow');
    nextBtn.hidden = false;
    nextBtn.disabled = false;
    ['tutorial-panel-prev', 'tutorial-panel-goals', 'tutorial-panel-diagram']
      .forEach(id => { $(id).hidden = true; });
    $('tutorial-panel').classList.remove('tut-panel-top');
    const panel = $('tutorial-panel');
    panel.hidden = false;
    Spotlight.show([], panel);
  }

  function hideTutorialStep() {
    Spotlight.hide();
    $('tutorial-panel').hidden = true;
  }

  // Lettura di una carta al primo tocco in mano (solo le carte che il copione
  // spiega, state.tutorial.card_reads): si apre lo sheet normale della carta
  // e, sopra l'immagine, un riquadro evidenzia una sezione alla volta,
  // spiegata sotto la carta. Finché la lettura non è finita lo sheet non si
  // chiude e i suoi pulsanti (Gioca, Chiudi…) restano spenti. rect è in %.
  let stopCardReading = null;   // chiude la lettura in corso, se c'è

  // Nel tutorial, la prima volta che si tocca una carta da spiegare: la lettura,
  // sezione per sezione (vedi _startCardReading)
  function maybeReadCard(iid) {
    const reads = isTutorial && currentState && currentState.tutorial && currentState.tutorial.card_reads;
    const def = getCardDef(iid);
    const sections = reads && def && reads[def.id];
    if (!sections || tutorialCardsRead.has(def.id)) return false;
    // Solo quando tocca al giocatore agire: nei passi di spiegazione la carta
    // resta da leggere per dopo
    const step = currentState.tutorial.step;
    if (!step || !step.goals.length) return false;
    tutorialCardsRead.add(def.id);
    hideTutorialStep();
    _startCardReading(def, sections);
    return true;
  }

  // Lettura di una carta: strato a schermo intero con la carta grande, un
  // riquadro dorato che si sposta sulla sezione spiegata e, sotto, il pannello
  // con la spiegazione (stesso aspetto dei passi del tutorial)
  function _startCardReading(def, sections) {
    const img = el('img', { alt: def.name, draggable: 'false' });
    CardArt.showFull(img, def.id);
    const box = el('div', { className: 'card-read-focus' });
    const card = el('div', { className: 'card-read-card' }, [img, box]);

    const prevBtn = el('button', { className: 'mbtn tut-arrow', 'aria-label': 'Indietro' }, ['‹']);
    const nextBtn = el('button', { className: 'mbtn mbtn-gold', 'aria-label': 'Avanti' }, ['›']);
    const progress = el('div', { className: 'tut-panel-progress' });
    const title = el('div', { className: 'tut-panel-title' });
    const text = el('div', { className: 'tut-panel-text' });
    const panel = el('div', { className: 'tut-panel card-read menu-frame menu-frame-small' }, [
      progress, title, text, el('div', { className: 'tut-panel-actions' }, [prevBtn, nextBtn]),
    ]);
    const overlay = el('div', { className: 'card-read-overlay' }, [card, panel]);
    document.body.appendChild(overlay);

    let i = 0;
    const render = () => {
      const s = sections[i];
      const [x, y, w, h] = s.rect;
      Object.assign(box.style, { left: `${x}%`, top: `${y}%`, width: `${w}%`, height: `${h}%` });
      progress.textContent = `${def.name} · ${i + 1} di ${sections.length}`;
      title.textContent = s.title;
      text.textContent = s.text;
      nextBtn.textContent = i < sections.length - 1 ? '›' : 'Ho capito';
      nextBtn.classList.toggle('tut-arrow', i < sections.length - 1);
      prevBtn.classList.toggle('invisible', i === 0);
    };
    stopCardReading = () => {
      stopCardReading = null;
      overlay.remove();
    };
    prevBtn.addEventListener('click', () => { haptic(); if (i > 0) { i--; render(); } });
    nextBtn.addEventListener('click', () => {
      haptic();
      if (++i < sections.length) { render(); return; }
      // Letta la carta si torna al tavolo: si gioca trascinandola
      stopCardReading();
      updateTutorialUI(currentState);
    });
    render();
  }

  function updateTutorialUI(state) {
    if (!isTutorial || !state.tutorial) {
      if (stopCardReading) stopCardReading();
      hideTutorialStep();
      return;
    }
    if (state.tutorial.completed || !state.tutorial.step) {
      if (stopCardReading) stopCardReading();
      if (!tutorialCompletedShown) {
        tutorialCompletedShown = true;
        showTutorialCompleted(state.tutorial.outro);
      }
      return;
    }
    // Durante la lettura di una carta il pannello resta nascosto, e lo schema
    // della Battaglia resta finché non si conferma o si torna indietro
    if (stopCardReading || tutorialBattlePreview) return;
    // Mentre si scelgono i Muri lo schermo serve tutto al vassoio
    showTutorialStep(state);
  }

  // Schema della Battaglia nel tutorial (step.battle_diagram): quando il
  // giocatore sceglie di attaccare il Bastione indicato, prima di mandare
  // l'attacco il pannello mostra come si calcola; «Attacca →» lo conferma,
  // «← Indietro» torna al passo senza attaccare.
  let tutorialBattlePreview = null;   // parametri dell'attacco in attesa di conferma
  let tutorialBattleConfirmed = false;

  function _previewTutorialBattle(params) {
    if (tutorialBattleConfirmed) { tutorialBattleConfirmed = false; return false; }
    const step = isTutorial && currentState && currentState.tutorial && currentState.tutorial.step;
    const diagram = step && step.battle_diagram;
    if (!diagram || params.defender_bastion_side !== diagram.side) return false;
    tutorialBattlePreview = params;
    const panel = $('tutorial-panel');
    $('tutorial-panel-title').textContent = diagram.title;
    $('tutorial-panel-text').hidden = true;
    $('tutorial-panel-goals').hidden = true;
    const box = $('tutorial-panel-diagram');
    box.innerHTML = '';
    box.appendChild(TutorialDiagram.render(diagram));
    box.hidden = false;
    const nextBtn = $('tutorial-panel-next');
    nextBtn.textContent = 'Attacca ›';
    nextBtn.classList.remove('tut-arrow');
    nextBtn.hidden = false;
    nextBtn.disabled = false;
    $('tutorial-panel-prev').hidden = false;
    $('tutorial-panel-prev').disabled = false;
    panel.classList.remove('tut-panel-top');
    panel.hidden = false;
    Spotlight.show([], panel);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Catalogo carte (consultabile dalla lobby, prima della partita)
  // ---------------------------------------------------------------------------

  let catalogList = [];      // definizioni in ordine di visualizzazione
  let catalogBuilt = false;
  let catalogFromGame = false;  // «‹» torna alla partita invece che alla lobby

  const CATALOG_SECTIONS = [
    { type: 'warrior',  label: 'Guerrieri' },
    { type: 'spell',    label: 'Magie' },
    { type: 'building', label: 'Costruzioni' },
  ];

  // Ordine del catalogo. Guerrieri: per Specie (elfi, nani, maghe, umani), ogni
  // Recluta seguita dal suo Eroe. Magie: Anatemi, Sortilegi, Incantesimi, ognuna
  // per costo crescente. Costruzioni: per costo crescente. A pari merito vale
  // l'ordine di cards.json (sort stabile).
  const CATALOG_SPECIES = ['elfo', 'nano', 'maga', 'umano'];
  const CATALOG_SCHOOLS = ['anatema', 'sortilegio', 'incantesimo'];
  const _rank = (list, v) => { const i = list.indexOf(v); return i < 0 ? list.length : i; };

  function catalogDefs(type) {
    const defs = Object.values(cardDefs).filter(c => c.type === type);
    if (type === 'warrior') {
      const byId = Object.fromEntries(defs.map(d => [d.id, d]));
      const recruits = defs.filter(d => d.subtype !== 'hero')
        .sort((a, b) => _rank(CATALOG_SPECIES, a.species) - _rank(CATALOG_SPECIES, b.species));
      const out = [];
      recruits.forEach(r => {
        out.push(r);
        if (r.evolves_into && byId[r.evolves_into]) out.push(byId[r.evolves_into]);
      });
      // Eroi senza Recluta in catalogo (non dovrebbero esserci): in coda
      defs.forEach(d => { if (!out.includes(d)) out.push(d); });
      return out;
    }
    if (type === 'spell') {
      return defs.sort((a, b) => (_rank(CATALOG_SCHOOLS, a.school) - _rank(CATALOG_SCHOOLS, b.school))
        || ((a.cost || 0) - (b.cost || 0)));
    }
    return defs.sort((a, b) => (a.cost || 0) - (b.cost || 0));
  }

  function openCatalog(fromGame = false) {
    haptic();
    catalogFromGame = fromGame;
    if (!catalogBuilt) buildCatalogGrid();
    Screens.show('catalog');
  }

  function closeCatalog() {
    haptic();
    if (!catalogFromGame) { Screens.show('lobby'); return; }
    catalogFromGame = false;
    Screens.show('game');
    // A schermo nascosto il campo non si misura: ricalcola le misure ora
    window.dispatchEvent(new Event('resize'));
  }

  function buildCatalogGrid() {
    const grid = $('cat-grid');
    grid.innerHTML = '';
    catalogList = [];

    CATALOG_SECTIONS.forEach(section => {
      const defs = catalogDefs(section.type);
      if (!defs.length) return;

      const box = el('div', { className: 'cat-section' });
      box.appendChild(el('div', { className: 'cat-section-title' }, [section.label]));

      const row = el('div', { className: 'cat-cards' });
      defs.forEach(def => {
        const idx = catalogList.length;
        catalogList.push(def);

        const cell = el('div', { className: 'cat-card' });
        const img = el('img', { alt: def.name, draggable: 'false' });
        img.loading = 'lazy';
        // Nella griglia basta l'anteprima; la carta ingrandita usa quella piena
        CardArt.setPreview(img, def.id);
        // Senza anteprima si ripiega sulla carta piena; senza nemmeno quello, una tessera col nome
        img.onerror = () => {
          if (!img.dataset.fallback) {
            img.dataset.fallback = '1';
            img.src = CardArt.imageUrl('full', def.id);
            return;
          }
          cell.innerHTML = '';
          cell.appendChild(el('div', { className: 'cat-card-fallback' }, [def.name]));
        };
        cell.appendChild(img);
        cell.addEventListener('click', () => { haptic(); showCatalogCard(idx); });
        row.appendChild(cell);
      });
      box.appendChild(row);
      grid.appendChild(box);
    });

    catalogBuilt = true;
  }

  function showCatalogCard(idx) {
    const def = catalogList[idx];
    if (!def) return;

    // Precarica le vicine per una navigazione fluida
    if (catalogList[idx - 1]) Render.preloadCardImage(catalogList[idx - 1].id);
    if (catalogList[idx + 1]) Render.preloadCardImage(catalogList[idx + 1].id);

    // Nome e tipo stanno già sulla carta: niente titolo, sotto le copie nel mazzo
    showCardNavSheet({
      title: '',
      note: `Copie nel mazzo: ${def.copies}`,
      def,
      ctx: {},
      pos: { idx, total: catalogList.length },
      onPrev: idx > 0 ? () => showCatalogCard(idx - 1) : null,
      onNext: idx < catalogList.length - 1 ? () => showCatalogCard(idx + 1) : null,
    });
  }

  async function onCreateLobby() {
    const name = $('in-create-name').value.trim();
    // Timer spento = 0; acceso senza un numero valido = 120 secondi
    const rawTimer = parseInt($('in-create-timer').textContent, 10);
    const timer = !$('in-create-timer-on').checked ? 0 : (rawTimer > 0 ? rawTimer : 120);
    if (!name) { Toast.show('Inserisci il tuo nome', 'error'); return; }
    PlayerName.set(name);
    try {
      const res = await api('/lobby/create', { player_name: name, turn_timer: timer });
      sessionToken = res.session_token;
      myPlayerId = res.player_id;
      lobbyCode = res.lobby_code;
      isCreator = true;
      isTutorial = false;
      saveSession();
      showWaitingRoom(res.lobby);
    } catch (e) {
      Toast.show(e.message, 'error');
    }
  }

  async function onJoinLobby() {
    const name = $('in-join-name').value.trim();
    const code = $('in-join-code').value.trim().toUpperCase();
    if (!name) { Toast.show('Inserisci il tuo nome', 'error'); return; }
    if (!code) { Toast.show('Inserisci il codice lobby', 'error'); return; }
    PlayerName.set(name);
    try {
      const res = await api('/lobby/join', { lobby_code: code, player_name: name });
      sessionToken = res.session_token;
      myPlayerId = res.player_id;
      lobbyCode = res.lobby_code;
      isCreator = false;
      isTutorial = false;
      saveSession();
      showWaitingRoom(res.lobby);
    } catch (e) {
      Toast.show(e.message, 'error');
    }
  }

  function showWaitingRoom(lobby) {
    lobbyCode = lobby.lobby_code;
    $('wait-code-text').textContent = lobby.lobby_code;
    waitingSeatsKey = '';
    $('wait-players').innerHTML = '';
    updateWaitingRoom(lobby);
    $('wait-status').textContent = '';
    Screens.show('wait');
    startLobbyPolling();
  }

  // Uscita dalla sala d'attesa: si torna a Crea / Unisciti. Se esce il
  // creatore, il server passa il ruolo al primo umano rimasto.
  function leaveWaitingRoom() {
    const code = lobbyCode, token = sessionToken;
    stopLobbyPolling();
    lobbyCode = null;
    sessionToken = null;
    myPlayerId = null;
    isCreator = false;
    Screens.show('multi');
    if (code && token) api('/lobby/leave', { lobby_code: code, session_token: token }).catch(() => {});
  }

  let waitingPlayers = [];
  let waitingSeatsKey = '';
  const LOBBY_SEATS = 4;

  function updateWaitingRoom(lobby) {
    // Il creatore può cambiare: se esce, il ruolo passa al primo umano rimasto
    isCreator = lobby.creator_id === myPlayerId;
    waitingPlayers = lobby.players || [];
    updateWaitingPlayers(waitingPlayers);

    const n = waitingPlayers.length;
    $('btn-start').hidden = !isCreator;
    $('btn-start').disabled = !lobby.can_start;
    document.querySelectorAll('.wait-deck-btn').forEach(btn => {
      const on = !!btn.dataset.decks === !!lobby.personal_decks;
      btn.classList.toggle('on', on);
      btn.hidden = !isCreator && !on;
      btn.disabled = !isCreator;
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    // La difficoltà serve solo se c'è almeno un Bot
    $('wait-bots').hidden = !isCreator || !waitingPlayers.some(p => p.is_bot);
    const difficulty = lobby.bot_difficulty || 'normal';
    document.querySelectorAll('.wait-diff-btn').forEach(btn => {
      const on = btn.dataset.diff === difficulty;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }

  // Posti al tavolo: l'ordine conta perché i Bastioni confinano con quelli dei
  // vicini, quindi il creatore può riordinare i giocatori (e rimuovere i Bot).
  // Il polling arriva ogni 2 s: si ridisegna solo se è cambiato qualcosa,
  // altrimenti l'elenco sfarfalla.
  function updateWaitingPlayers(players) {
    const key = JSON.stringify([isCreator, myPlayerId, players.map(p => [p.player_id, p.name, p.is_bot, p.deck && p.deck.name])]);
    if (key === waitingSeatsKey) return;
    waitingSeatsKey = key;

    const list = $('wait-players');
    const shown = new Set([...list.querySelectorAll('[data-pid]')].map(n => n.dataset.pid));
    list.innerHTML = '';
    for (let i = 0; i < LOBBY_SEATS; i++) {
      const p = players[i];
      const hex = el('span', { className: 'seat-hex' }, [el('span', {}, [String(i + 1)])]);
      // Colore del posto: lo stesso del giocatore nella cronaca (--seat-N)
      const style = `--seat-color: var(--seat-${i})`;
      if (!p) {
        // Il Bot si siede nel primo posto libero: il pulsante sta lì
        const add = isCreator && i === players.length
          ? el('button', {
              className: 'seat-add', 'aria-label': 'Aggiungi un Bot in questo posto',
              onclick: () => { haptic(); editLobby('/lobby/add_bot'); },
            }, ['+ Bot'])
          : null;
        list.appendChild(el('div', { className: 'wait-seat empty', style },
          [hex, el('span', { className: 'seat-name' }, ['Posto libero']), add]));
        continue;
      }
      const tag = p.is_bot ? 'Bot' : (p.player_id === myPlayerId ? 'tu' : '');
      const mine = p.player_id === myPlayerId;
      // Etichetta (o mazzo personale) sotto il nome: in riga lascerebbe poco spazio ai nomi lunghi
      const children = [
        hex,
        el('span', { className: 'seat-who' }, [
          el('span', { className: 'seat-name' }, [p.name]),
          Campaign.seatDeck(p, mine || (isCreator && p.is_bot),
            params => editLobby('/lobby/deck', { ...params, ...(mine ? {} : { bot_id: p.player_id }) }))
            || (tag ? el('span', { className: 'seat-tag' }, [tag]) : null),
        ]),
      ];
      if (isCreator) {
        const seatBtn = (label, ariaLabel, disabled, onClick) => el('button', {
          className: 'seat-btn', 'aria-label': ariaLabel,
          disabled: disabled ? '' : null,
          onclick: () => { haptic(); onClick(); },
        }, [label]);
        children.push(el('span', { className: 'seat-tools' }, [
          seatBtn('▲', 'Sposta su', i === 0, () => moveWaitingPlayer(i, -1)),
          seatBtn('▼', 'Sposta giù', i === players.length - 1, () => moveWaitingPlayer(i, 1)),
          p.is_bot ? seatBtn('✕', 'Rimuovi Bot', false,
            () => editLobby('/lobby/remove_bot', { bot_id: p.player_id })) : null,
        ]));
      }
      const cls = 'wait-seat' + (p.is_bot ? ' bot' : '') + (shown.size && !shown.has(p.player_id) ? ' seat-enter' : '');
      list.appendChild(el('div', { className: cls, style, dataset: { pid: p.player_id } }, children));
    }
  }

  function moveWaitingPlayer(index, delta) {
    const order = waitingPlayers.map(p => p.player_id);
    const j = index + delta;
    if (j < 0 || j >= order.length) return;
    [order[index], order[j]] = [order[j], order[index]];
    editLobby('/lobby/reorder', { order });
  }

  async function editLobby(path, params = {}) {
    try {
      const lobby = await api(path, { lobby_code: lobbyCode, session_token: sessionToken, ...params });
      updateWaitingRoom(lobby);
    } catch (e) {
      Toast.show(e.message, 'error');
    }
  }

  function startLobbyPolling() {
    stopLobbyPolling();
    lobbyPollTimer = setInterval(async () => {
      try {
        const lobby = await apiFetch(`/lobby/${lobbyCode}`);
        if (!lobbyPollTimer) return;  // uscito dalla sala durante la richiesta
        updateWaitingRoom(lobby);
        if (lobby.game_id && !gameId) {
          stopLobbyPolling();
          gameId = lobby.game_id;
          saveSession();
          const gameState = await apiFetch(`/game/${lobby.game_id}?session_token=${sessionToken}`);
          enterGame(gameState);
        }
      } catch (e) {
        // Sala chiusa (es. riavvio del server): inutile restare in attesa
        if (e.message === 'Lobby non trovata' && lobbyPollTimer) {
          leaveWaitingRoom();
          Toast.show("La sala d'attesa non esiste più", 'error');
        }
      }
    }, 2000);
  }

  function stopLobbyPolling() { clearInterval(lobbyPollTimer); lobbyPollTimer = null; }

  async function onStartGame() {
    try {
      $('wait-status').textContent = 'Avvio partita…';
      const res = await api('/lobby/start', { lobby_code: lobbyCode, session_token: sessionToken });
      gameId = res.game_id;
      saveSession();
      enterGame(res.state);
    } catch (e) {
      $('wait-status').textContent = e.message;
      Toast.show(e.message, 'error');
    }
  }

  function copyLobbyCode() {
    const text = $('wait-code-text').textContent.trim();
    const done = () => Toast.show('Codice copiato!', 'success');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => Toast.show(`Codice: ${text}`));
    } else {
      Toast.show(`Codice: ${text}`);
    }
  }

  // ---------------------------------------------------------------------------
  // WebSocket
  // ---------------------------------------------------------------------------

  function connectGameWS() {
    if (!gameId || !myPlayerId) return;
    WS.connect(gameId, myPlayerId);
    if (wsHandlersBound) return;
    wsHandlersBound = true;

    WS.on('state_update', (msg) => {
      if (msg.state) onStateUpdate(msg.state, msg.action, msg.result);
    });
    WS.on('game_started', (msg) => {
      if (msg.state) enterGame(msg.state);
    });
    WS.on('turn_started', (msg) => {
      stopLocalTimer();
      Render.timerHide();
      if (msg.seconds && msg.seconds > 0) {
        Render.timerStart(msg.seconds);
        startLocalTimer(msg.seconds);
      }
    });
    WS.on('turn_warning', (msg) => {
      startLocalTimer(msg.seconds_left);
    });
    WS.on('player_connected', (msg) => {
      if (msg.player_id === myPlayerId || !currentState) return;
      Toast.show(`${playerName(msg.player_id)} è di nuovo al tavolo`);
    });
    WS.on('player_disconnected', (msg) => {
      if (msg.player_id === myPlayerId || !currentState || currentState.winner_id) return;
      Toast.show(`${playerName(msg.player_id)} si è disconnesso`);
    });
    WS.on('disconnected', () => {
      if (currentState && !currentState.winner_id) Render.ticker('Connessione persa, riconnessione…');
    });
    WS.on('rematch_offer', (msg) => {
      rematchOffer = msg;
      if (currentState && currentState.winner_id) updateRematchUI(currentState);
    });
    WS.on('error', (msg) => {
      DragPlay.reject();
      Toast.show(msg.message || 'Errore', 'error');
      // Blocco dovuto a un'interazione in attesa: riapre gli sheet pendenti
      // nell'ordine giusto (prima la ricerca, poi Biblioteca & co.)
      if (msg.message && msg.message.includes('Biblioteca') && currentState) {
        _openPendingSheets(currentState);
      }
    });
  }

  // La mia interazione in attesa, solo se è la prima della coda: il server
  // risolve pending_interactions in ordine (es. Malcomune con due avversari),
  // quindi una mia interazione più indietro va solo attesa.
  function _myPendingInteraction(state) {
    const first = state && state.pending_interactions && state.pending_interactions[0];
    return first && first.player_id === myPlayerId ? first : null;
  }

  function playerName(pid) {
    if (!currentState) return pid;
    const p = currentState.players.find(p => p.id === pid);
    return p ? p.name : pid;
  }

  // ---------------------------------------------------------------------------
  // Ciclo di stato
  // ---------------------------------------------------------------------------

  function enterGame(state) {
    stopLobbyPolling();
    gameId = gameId || state.game_id;
    currentState = state;
    rematchOffer = null;
    chronicleSeenId = Chronicle.lastId(state);
    Dice.fromState(state, myPlayerId, cardDefs, { silent: true });
    CardArt.preload(Object.keys(cardDefs));
    saveSession();
    connectGameWS();
    Screens.show('game');
    _lastTurnPlayer = state.current_player_id;
    Render.game(state, myPlayerId);
    applyWallFlips();
    refreshDock();
    // Partita appena iniziata (in cronaca solo l'apertura del turno): segnaturno sul primo turno
    if (!state.tutorial && !state.winner_id && state.turn === 1 && Chronicle.entries(state).every(e => e.kind === 'turn')) {
      TurnDial.play(1, () => {
        if (currentState && currentState.game_id === state.game_id && currentState.current_player_id === state.current_player_id) _showTurnBanner(state.current_player_id);
      });
    }
    _openPendingSheets(state);
    if (state.winner_id && !isTutorial) showGameOver(state);
    // Tutorial: aggiornata per ultima, così un eventuale sheet di completamento
    // non venga chiuso da altra logica di questo ciclo.
    if (isTutorial) updateTutorialUI(state);
  }

  function confirmLeaveGame() {
    // Nel tutorial si torna al menu (l'avversario è il Manichino)
    if (isTutorial) {
      Sheet.confirm('Abbandonare il tutorial?', 'Tornerai al menu.', exitTutorial,
        { yesLabel: 'Abbandona', danger: true });
      return;
    }
    Sheet.confirm(
      'Abbandonare la partita?',
      'Verrai eliminato dalla partita e non potrai rientrare.',
      async () => {
        leavingGame = true;
        try {
          await api('/game/action', {
            game_id: gameId, session_token: sessionToken,
            action: 'leave_game', params: {},
          });
        } catch (_) {
          // partita già finita o non più raggiungibile: esci comunque
        }
        clearSession();
        location.href = '/m';
      },
      { yesLabel: 'Abbandona', danger: true },
    );
  }

  function _showTurnBanner(playerId) {
    if (playerId === myPlayerId) {
      TurnBanner.show('Tocca a te');
      haptic(40);
    } else {
      TurnBanner.show(`Tocca a ${playerName(playerId)}`, true);
    }
  }

  function onStateUpdate(state, action, result) {
    if (leavingGame) return;
    const prevTurnPlayer = _lastTurnPlayer;
    const prevTurn = currentState && currentState.game_id === state.game_id ? currentState.turn : null;
    currentState = state;
    _lastTurnPlayer = state.current_player_id;

    const turnChanged = prevTurnPlayer !== state.current_player_id && !state.winner_id;
    const myTurnStarts = turnChanged && state.current_player_id === myPlayerId;
    // Nuovo turno di gioco: prima il segnaturno, poi il banner (e i miei tiri dopo entrambi)
    const roundStarts = turnChanged && !state.tutorial && prevTurn != null && state.turn > prevTurn;
    const dialMs = roundStarts ? TurnDial.duration(state.turn) : 0;

    // Le carte si spostano con una transizione invece di ricomparire di colpo
    const screen = $('scr-game');
    const before = Motion.snapshot(screen);
    Render.game(state, myPlayerId);
    applyWallFlips();
    Motion.play(before, screen, _motionOptions(state));

    // Banner al cambio turno. I miei tiri di dado: a inizio del mio turno
    // (Estrattore) dopo il banner, a fine turno (Granaio) prima del banner
    // del giocatore successivo
    Dice.fromState(state, myPlayerId, cardDefs, { silent: !action, delay: myTurnStarts ? dialMs + 1700 : 0 });
    if (turnChanged) {
      const nextId = state.current_player_id;
      // Nel frattempo il turno può essere già passato oltre
      const banner = () => { if (currentState.current_player_id === nextId) _showTurnBanner(nextId); };
      const announce = () => (roundStarts ? TurnDial.play(state.turn, banner) : banner());
      if (myTurnStarts) announce();
      else Dice.afterRolls(announce);
    }

    // Esiti dell'azione
    if (result) {
      if (result.life_lost > 0 && result.defender_id) {
        Render.flashOpponent(result.defender_id);
        if (result.defender_id === myPlayerId) {
          Toast.show('Hai perso una Vita!', 'error');
          haptic(80);
        }
      }

      // Eracle: scarta una Costruzione avversaria
      if (action === 'battle' && result.eracle_destroy_triggered &&
          result.eracle_targets && result.eracle_targets.length > 0 &&
          state.current_player_id === myPlayerId) {
        const defender = state.players.find(p => p.id === result.defender_id);
        const targetIds = new Set(result.eracle_targets.map(b => b.instance_id));
        pickBuilding({
          title: 'Orda di Eracle — scarta una Costruzione',
          subtitle: 'Hai inflitto almeno 3 Danni: scegli una Costruzione del difensore',
          players: defender ? [defender] : [],
          filter: (b) => targetIds.has(b.instance_id),
          locked: true,
          cancelLabel: null,
          onPick: (b) => sendAction('eracle_destroy', {
            building_instance_id: b.instance_id,
            target_player_id: result.defender_id,
          }),
        });
        _renderChronicle(state, action);
        refreshDock();
        return;
      }
    }

    _renderChronicle(state, action);

    // Nel tutorial la vittoria sul Manichino chiude il copione (pannello finale)
    if (state.winner_id && !isTutorial) {
      setTimeout(() => showGameOver(state), 900);
      return;
    }

    // Sheet pendenti (ricerca, biblioteca, ecc.) o chiusura di quelli superati
    const hadPending = _openPendingSheets(state);
    if (!hadPending && Sheet.isOpen()) {
      // Gli sheet di consultazione (Regioni, carte in campo, avversari, cronaca…)
      // restano aperti e si aggiornano; quelli di scelta sono superati quando
      // cambia il turno.
      if (!Sheet.refresh() && prevTurnPlayer !== state.current_player_id) Sheet.close(true);
    }

    refreshDock();

    // Tutorial: aggiornata per ultima (vedi nota in enterGame).
    if (isTutorial) updateTutorialUI(state);
  }

  function _openPendingSheets(state) {
    const me = state.players.find(p => p.id === myPlayerId);
    const myPending = _myPendingInteraction(state);

    if (state.pending_search && state.pending_search.player_id === myPlayerId && state.search_deck) {
      showSearchSheet(state.search_deck, state.pending_search);
      return true;
    }
    if (myPending) {
      if (myPending.type === 'cardo_move') showCardoSheet();
      else if (myPending.type === 'agilpesca_discard') showAgilpescaSheet();
      else if (myPending.type === 'magiscudo_counter') showMagiscudoSheet(myPending);
      else if (myPending.type === 'malcomune_discard') showMalcomuneSheet(myPending);
      else if (myPending.type === 'evelyn_recast') showEvelynRecastSheet(myPending);
      else showBibliotecaSheet(myPending);
      return true;
    }
    if (me && me.pending_velocemento_buildings && me.pending_velocemento_buildings.length > 0) {
      showVelocementoSheet(me.pending_velocemento_buildings);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Cronaca della partita (testi dal server, formattati da chronicle.js)
  // ---------------------------------------------------------------------------

  // Il ticker mostra l'ultima voce arrivata; la cronaca completa è nello sheet
  function _renderChronicle(state, action) {
    const fresh = Chronicle.newSince(chronicleSeenId, state).filter(e => e.kind !== 'turn');
    chronicleSeenId = Chronicle.lastId(state);
    if (fresh.length) {
      const last = fresh[fresh.length - 1];
      Render.ticker(Chronicle.toHTML(last.text, state, { cardDefs, myPlayerId }));
    }
    if (action === 'leave_game') {
      (state.recent_events || []).forEach(ev => {
        if (ev.type === 'abandon' && ev.player_id !== myPlayerId) {
          Toast.show(`${playerName(ev.player_id)} ha abbandonato la partita`, 'error');
        }
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Timer locale
  // ---------------------------------------------------------------------------

  function startLocalTimer(seconds) {
    stopLocalTimer();
    timerSecondsLeft = seconds;
    Render.timer(timerSecondsLeft);
    timerInterval = setInterval(() => {
      timerSecondsLeft--;
      if (timerSecondsLeft <= 0) {
        stopLocalTimer();
        Render.timerHide();
      } else {
        Render.timer(timerSecondsLeft);
        if (timerSecondsLeft === 15 && currentState && currentState.current_player_id === myPlayerId) {
          Toast.show('Restano 15 secondi!', 'error');
          haptic(60);
        }
      }
    }, 1000);
  }

  function stopLocalTimer() { clearInterval(timerInterval); timerInterval = null; }

  // ---------------------------------------------------------------------------
  // Dock contestuale
  // ---------------------------------------------------------------------------

  function bindGameChrome() {
    Board.mount($('board'), { onTap: onRegionTap });
    $('st-lives').addEventListener('click', () => { haptic(); openLivesSheet(); });
    $('st-fx').addEventListener('click', () => { haptic(); openActiveFxSheet(); });
    $('tb-leave').addEventListener('click', () => { haptic(); confirmLeaveGame(); });
    $('ticker').addEventListener('click', () => { haptic(); openLogSheet(); });
    tapNow($('st-next'));
    tapNow($('st-attack'));
    tapNow($('dock-horde'));
    drawSwords();

    bindCardPeek();
  }

  // Carta intera al centro dello schermo con il dito sulla mano: compare se il
  // dito resta fermo un attimo o appena si muove; scorrendo sulle altre carte
  // cambia, sollevandolo sparisce. Il tocco breve non fa nulla (onHandTap).
  // Portando il dito fuori dalla mano verso l'alto la carta si trascina in campo
  // per giocarla (drag.js). Tenendo il dito su una carta girata, le altre girate
  // le si impilano sotto e si posano insieme come Muri (wallStack).
  // La mano non scorre (touch-action: none in mobile.css).
  function bindCardPeek() {
    const hand = $('hand');
    const HOLD_MS = 220;
    let holdTimer = null, peeking = false, suppressClick = false, dragging = false;
    let dragRefused = false;  // trascinamento non partito: non si riprova a ogni movimento del dito
    let startX = 0, startY = 0, startCard = null, current = null, img = null;
    let lastX = 0, lastY = 0;

    // Pressione prolungata su una carta girata con altre girate in mano: la pila
    // parte subito sotto il dito, senza mostrare la carta
    function startStack(card) {
      const extras = wallStack(card);
      if (!extras.length || !startFlippedWallDrag(card, lastX, lastY, extras)) return false;
      holdTimer = null;
      dragging = true;
      peeking = true;  // al rilascio il click non deve aprire lo sheet
      haptic();
      return true;
    }

    function startPeek(card) {
      clearTimeout(holdTimer);
      holdTimer = null;
      peeking = true;
      haptic();
      show(card);
    }

    function show(card) {
      if (!card || card === current) return;
      const def = getCardDef(card.dataset.instanceId);
      if (!def) return;
      // In mano si alza la carta sotto il dito, come al passaggio del mouse sul desktop
      if (current) current.classList.remove('peeked');
      card.classList.add('peeked');
      hand.classList.add('peeking');
      current = card;
      if (!img) {
        img = document.createElement('img');
        img.className = 'card-peek';
        img.alt = '';
        document.body.appendChild(img);
      }
      CardArt.showFull(img, def.id);
      img.alt = def.name;
      img.hidden = false;
    }

    function end() {
      clearTimeout(holdTimer);
      holdTimer = null;
      if (peeking) {
        peeking = false;
        // Sollevando il dito il browser può generare il click: non deve aprire lo sheet
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 400);
      }
      if (current) current.classList.remove('peeked');
      hand.classList.remove('peeking');
      current = null;
      if (img) img.hidden = true;
    }

    hand.addEventListener('touchstart', e => {
      if (e.touches.length !== 1) { end(); return; }
      const card = e.target.closest('.card.has-art');
      if (!card) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      lastX = startX;
      lastY = startY;
      startCard = card;
      dragRefused = false;
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => { if (!startStack(card)) startPeek(card); }, HOLD_MS);
    }, { passive: true });

    hand.addEventListener('touchmove', e => {
      const t = e.touches[0];
      lastX = t.clientX;
      lastY = t.clientY;
      if (dragging) { DragPlay.move(t.clientX, t.clientY); return; }
      // Il dito esce dalla mano verso l'alto: si trascina la carta che mostrava
      if (!dragRefused && t.clientY < hand.getBoundingClientRect().top - 12) {
        const card = current || startCard;
        // Carte girate: si trascinano nei Bastioni, come Muri
        if (card && card.isConnected && wallFlips.has(card.dataset.instanceId)) {
          dragRefused = !startFlippedWallDrag(card, t.clientX, t.clientY);
        } else if (card && card.isConnected && canDragFromHand()) {
          dragRefused = !startHandDrag(card, t.clientX, t.clientY);
        }
        if (DragPlay.active()) {
          clearTimeout(holdTimer);
          holdTimer = null;
          dragging = true;
          peeking = true;  // al rilascio il click non deve aprire lo sheet
          if (current) current.classList.remove('peeked');
          current = null;
          if (img) img.hidden = true;
          return;
        }
      }
      const under = document.elementFromPoint(t.clientX, t.clientY);
      const card = under && under.closest('#hand .card.has-art');
      if (holdTimer) {
        // Il dito si muove prima della pressione prolungata: si sfoglia subito
        if (Math.hypot(t.clientX - startX, t.clientY - startY) > 8) startPeek(card);
        return;
      }
      if (peeking) show(card);
    }, { passive: true });

    hand.addEventListener('touchend', e => {
      if (dragging) {
        dragging = false;
        const t = e.changedTouches[0];
        DragPlay.end(t.clientX, t.clientY);
      }
      end();
    });
    hand.addEventListener('touchcancel', () => {
      if (dragging) { dragging = false; DragPlay.cancel(); }
      end();
    });
    hand.addEventListener('contextmenu', e => e.preventDefault());
    hand.addEventListener('click', e => {
      if (!suppressClick) return;
      suppressClick = false;
      e.stopPropagation();
      e.preventDefault();
    }, true);
  }

  function me() {
    return currentState ? currentState.players.find(p => p.id === myPlayerId) : null;
  }

  function isMyTurn() {
    return currentState && currentState.current_player_id === myPlayerId;
  }

  // C'è una mia risposta in sospeso (ricerca, Biblioteca, Velocemento…)?
  function myAnswerPending() {
    const my = me();
    return !!(_myPendingInteraction(currentState) ||
      (currentState.pending_search && currentState.pending_search.player_id === myPlayerId) ||
      (my && my.pending_velocemento_buildings && my.pending_velocemento_buildings.length > 0));
  }

  // Attese generate da avversari mentre è il mio turno (rispondono loro)
  function opponentAnswerPending() {
    return (currentState.pending_interactions || [])
      .find(i => i.type === 'magiscudo_counter' || i.type === 'malcomune_discard') || null;
  }

  // Spade dei pulsanti Orde (tre a ventaglio, come sulle carte) e Attacca
  // (due incrociate): lame chiare ed else dorate sopra la stessa sagoma in scuro, che fa da filo
  function drawSwords() {
    const sword = (top, w) =>
      `<path class="bl" d="M12 ${top}L${12 + w} ${top + 2.4}V15H${12 - w}V${top + 2.4}Z"/>` +
      `<g class="hl"><rect x="${12 - 1.7 * w}" y="15" width="${3.4 * w}" height="1.6"/>` +
      `<rect x="11.25" y="16.6" width="1.5" height="3.6"/><circle cx="12" cy="21.3" r="1.45"/></g>`;
    const SWORDS = {
      // il ventaglio rimpicciolito, per occupare quanto le spade incrociate
      fan: `<g transform="translate(12 12) scale(0.85) translate(-12 -12)">` +
           `<g transform="rotate(-21 12 31)">${sword(2.6, 1.15)}</g>` +
           `<g transform="rotate(21 12 31)">${sword(2.6, 1.15)}</g>${sword(0.6, 1.2)}</g>`,
      cross: `<g transform="rotate(-42 12 12.5)">${sword(1.2, 1.3)}</g>` +
             `<g transform="rotate(42 12 12.5)">${sword(1.2, 1.3)}</g>`,
    };
    document.querySelectorAll('[data-swords]').forEach(g => {
      const d = SWORDS[g.dataset.swords];
      g.innerHTML = `<svg viewBox="-1.2 -1.2 26.4 26.4" aria-hidden="true"><g class="rim">${d}</g>${d}</svg>`;
    });
  }

  // Riga sotto il campo: il suggerimento della fase e Rispondi; Orde, Attacca e
  // il passo successivo del turno stanno nella riga delle risorse
  function refreshDock() {
    const dock = $('dock');
    const next = $('st-next');
    // Le carte della mano sono riusate tra un render e l'altro: si riaccendono qui
    document.querySelectorAll('#hand .card.unplayable').forEach(c => c.classList.remove('unplayable'));
    if (!currentState) { dock.replaceChildren(); next.disabled = true; $('st-attack').hidden = true; $('dock-horde').hidden = true; return; }
    const my = me();
    const mine = isMyTurn();
    Render.phaseDimmed(!mine);

    const mkBtn = (label, variant, onClick, disabled = false, id = null) => {
      const b = el('button', { className: `dk-btn${variant ? ` ${variant}` : ''}`, type: 'button' }, [el('span', {}, [label])]);
      if (id) b.id = id;  // usato dallo spotlight dei tutorial
      b.disabled = disabled;
      b.addEventListener('click', () => { haptic(); onClick(); });
      tapNow(b);
      return b;
    };
    const hint = (text, cls = '') => el('div', { className: `dock-hint${cls ? ` ${cls}` : ''}` }, [text]);
    const wait = (text) => el('div', { className: 'dock-wait' }, [text, el('span', { className: 'dots' })]);

    const items = [];
    const blocking = mine ? opponentAnswerPending() : null;
    const acts = my ? (my.actions_remaining ?? 0) : 0;
    // Muri posati da poco: i successivi (fino a 3) rientrano nella stessa Azione
    const slots = my ? (my.wall_slots || 0) : 0;

    // Quarta sezione della riga delle risorse: Schieramento, Battaglia, Fine turno
    const phase = currentState.phase;
    const toBattle = phase === 'schieramento', toEnd = phase === 'battaglia';
    next.firstChild.textContent = toEnd ? 'Fine' : toBattle ? 'Battaglia ›' : 'Schieramento ›';
    next.disabled = !mine || !!blocking || !!myAnswerPending() || phase === 'end';
    next.className = 'dk-btn st-next' + (toEnd ? ' dk-danger'
      : !next.disabled && phase === 'action' && acts === 0 && slots === 0 ? ' dk-gold dk-pulse' : '');
    next.onclick = () => { haptic(); if (toEnd) confirmEndTurn(); else sendAction('next_phase', {}); };
    // Tra il Mana e il passo successivo: Orde nello Schieramento, Attacca in
    // Battaglia. Sempre presenti nella loro fase; spenti, al tocco dicono perché
    const busy = !mine ? 'Non è il tuo turno'
      : blocking || myAnswerPending() ? 'Prima va risolta la scelta in corso' : '';
    const symButton = (btn, show, why, onClick) => {
      btn.hidden = !show;
      btn.classList.toggle('off', !!why);
      btn.onclick = () => { haptic(); if (why) Toast.show(why, 'error'); else onClick(); };
    };
    const hordes = (my && my.available_hordes) || [];
    symButton($('dock-horde'), phase === 'schieramento',
      busy || (hordes.length === 0 ? 'Nessuna Orda da attivare' : ''), openHordeSheet);
    const attackWhy = busy
      || (!(currentState.battles_remaining > 0) ? 'Nessun attacco rimasto in questo turno'
      : !(my && (my.field.vanguard || []).length > 0) ? 'Nessun Guerriero in Avanscoperta' : '');
    symButton($('st-attack'), toEnd, attackWhy, openBattleSheet);

    if (myAnswerPending()) {
      // Interazioni pendenti che mi riguardano → un solo pulsante che riapre lo sheet
      items.push(hint('Devi rispondere prima di continuare.'),
        mkBtn('Rispondi', 'dk-gold dk-pulse', () => _openPendingSheets(currentState)));
    } else if (!mine) {
      items.push(wait(`Tocca a ${playerName(currentState.current_player_id)}`));
    } else if (blocking) {
      const what = blocking.type === 'magiscudo_counter' ? 'Magiscudo' : 'Malcomune';
      items.push(wait(`In attesa di ${playerName(blocking.player_id)} (${what})`));
    } else if (currentState.phase === 'action') {
      const hasCards = my && my.hand && my.hand.length > 0;
      const hasEthereal = my && my.ethereal_card;
      if (acts > 0 || slots > 0) {
        // Le carte si giocano trascinandole (girate col doppio tocco per i Muri)
        // e le Costruzioni si completano dal Villaggio
        // I Muri ancora posabili hanno lo stesso corpo degli altri suggerimenti
        items.push(hint(slots > 0 ? `Ancora ${slots} Mur${slots === 1 ? 'o' : 'i'} in quest'Azione.`
          : !hasCards ? 'Nessuna carta in mano'
          : 'Trascina per giocare, doppio tocco per un Muro', slots === 0 && hasCards ? 'dock-hint-sm' : ''));
      } else {
        // Azioni finite: restano le giocate che non consumano Azioni (Orde, eterea,
        // Decumano); le carte non giocabili gratis si spengono
        const freePlays = my && hasFreePlays(my);
        const freeCompletes = my && completableBuildings(my).length > 0;
        if (freePlays) {
          document.querySelectorAll('#hand .card').forEach(c => {
            c.classList.toggle('unplayable', !isFreePlay(my, c.dataset.instanceId));
          });
        }
        items.push(hint(
          hasEthereal && !freeCompletes ? 'Gioca la carta eterea o passa allo Schieramento'
          : freePlays && freeCompletes ? 'Puoi ancora giocare le carte accese o completare'
          : freePlays ? 'Puoi ancora giocare le carte accese'
          : freeCompletes ? 'Puoi ancora completare Costruzioni'
          : 'Azioni esaurite'));
      }
    } else if (currentState.phase === 'schieramento') {
      items.push(hint('Tocca una Regione per spostare i Guerrieri'));
    } else if (currentState.phase === 'battaglia') {
      items.push(hint(canAttackNow() ? 'Scegli chi attaccare' : 'Nessun attacco possibile'));
    }

    dock.replaceChildren(...items);
  }

  // -- Campo: Regioni toccate -----------------------------------------------------

  // Tocco su una Regione: le mie si aprono come sempre (Guerrieri da spostare,
  // Muri, Costruzioni da completare), quelle degli altri in sola lettura
  function onRegionTap(slot) {
    const { ownerId, region } = Board.slotInfo(slot);
    if (!currentState || !ownerId) return;
    haptic();
    if (ownerId !== myPlayerId) { openEnemyRegionSheet(ownerId, region); return; }
    if (region === 'vanguard') openVanguardSheet();
    else if (region === 'village') openVillageSheet();
    else openBastionSheet(region === 'bastion_left' ? 'left' : 'right');
  }

  // Posso attaccare ora? (mio turno, Battaglia, attacchi rimasti, Guerrieri in Avanscoperta)
  function canAttackNow() {
    const my = me();
    return !!(currentState && isMyTurn() && currentState.phase === 'battaglia' &&
      currentState.battles_remaining > 0 && my && (my.field.vanguard || []).length > 0 &&
      !myAnswerPending() && !opponentAnswerPending());
  }

  function confirmEndTurn() {
    Sheet.confirm('Terminare il turno?', 'Pescherai fino a riempire la mano e il turno passerà al prossimo giocatore.', () => {
      sendAction('end_turn', {});
    }, { yesLabel: 'Fine turno', danger: true });
  }

  // ---------------------------------------------------------------------------
  // Mano → dettaglio carta → gioco
  // ---------------------------------------------------------------------------

  let lastHandTap = null;  // {iid, t}: per il doppio tocco

  function onHandTap(iid) {
    // Doppio tocco: la carta si gira per essere giocata come Muro, o torna di fronte
    const now = Date.now();
    if (lastHandTap && lastHandTap.iid === iid && now - lastHandTap.t < 400) {
      lastHandTap = null;
      haptic();
      const on = !wallFlips.has(iid);
      if (on) wallFlips.add(iid); else wallFlips.delete(iid);
      const card = document.querySelector(`#hand .card[data-instance-id="${CSS.escape(iid)}"]`);
      CardArt.flipWall(card, on);
      return;
    }
    lastHandTap = { iid, t: now };
    // Le carte in mano si giocano trascinandole e si guardano tenendoci sopra il
    // dito: il tocco breve apre solo, nel tutorial, la lettura di una carta da
    // spiegare (una volta sola; a lettura finita la scheda si chiude)
    if (maybeReadCard(iid)) haptic();
  }

  // -- Giocare le carte trascinandole dalla mano al campo (drag.js) -----------

  // Le mie Regioni sul campo (board.js): la carta si lascia sul triangolo, o appena fuori
  const DROP_SLOTS = {
    bastion_left: 'c_bastion_left', vanguard: 'c_vanguard',
    bastion_right: 'c_bastion_right', village: 'c_village',
  };

  // La carta trascinata è un po' più piccola di quella in mano, così non copre
  // le Regioni: si lascia dove la si vede (drag.js cerca la zona al suo centro)
  const DRAG_SCALE = 0.8;

  function dropZone(key) {
    const slot = DROP_SLOTS[key];
    const shape = slot && Board.shape(slot);
    return shape ? { key, el: shape, contains: (x, y) => Board.contains(slot, x, y) } : null;
  }

  // Nel mio turno, in fase Azioni
  function canDragFromHand() {
    return !!me() && isMyTurn() && currentState.phase === 'action';
  }

  // Perché la carta ora non si può giocare (o null). Si trascina lo stesso, verso
  // il campo come una Magia, e al rilascio torna in mano con l'errore.
  function dragRefusal(iid, def, my, keys) {
    if (!(my.actions_remaining > 0 || isFreePlay(my, iid))) return 'Azioni esaurite per questo turno.';
    const err = playError(iid);
    if (err) return err;
    if (keys.length) return null;
    return def && def.type === 'warrior'
      ? `Nessuna Recluta compatibile in campo per evolvere ${def.name}.`
      : 'Non hai nessun Guerriero in campo a cui assegnare il Trono.';
  }

  function startHandDrag(card, x, y) {
    const iid = card.dataset.instanceId;
    // Tutorial: una carta da spiegare non ancora letta apre la lettura invece di partire
    if (maybeReadCard(iid)) return false;
    const def = getCardDef(iid);
    const keys = DragPlay.zonesFor(def, me(), getCardDef);
    // Verso il campo: la carta sopra la tavola, sotto i nomi degli avversari (le
    // Magie con bersaglio si giocano come le altre, il bersaglio si sceglie dopo)
    const towardField = (px, py) => {
      const b = $('board').getBoundingClientRect();
      return py > b.top + b.height * 0.12 && py < b.bottom;
    };
    const refusal = dragRefusal(iid, def, me(), keys);
    if (refusal) {
      DragPlay.start(card, x, y, {
        zones: [], fieldTest: towardField, noGlow: true, lift: 0.5, scale: DRAG_SCALE,
        onDrop: () => { Toast.show(refusal, 'error'); return false; },
      });
      return true;
    }
    // Magie, Trono ed Eroi: basta portarli un po' sopra la mano, verso il campo.
    // Trono ed Eroi si lasciano anche sul riquadro della Regione del loro Guerriero
    // (i Bastioni stanno in basso, fuori da quella fascia); il Guerriero, se ce
    // n'è più d'uno, si sceglie dopo: i riquadri non mostrano le singole carte.
    const asSpell = def.type === 'spell' || def.id === 'trono' || def.subtype === 'hero';
    const zoneKeys = def.type === 'spell' ? []
      : def.id === 'trono' ? PICKER_ZONES.map(z => z.key).filter(r => zoneWarriors(me(), r).length > 0)
      : keys;
    const zones = zoneKeys.map(dropZone).filter(Boolean);
    const fieldTest = asSpell ? towardField : null;
    // La carta sta sopra il dito, che altrimenti la coprirebbe
    DragPlay.start(card, x, y, {
      zones, fieldTest, lift: 0.5, scale: DRAG_SCALE, onDrop: key => playDropped(iid, def, key),
      choiceOpen: () => Sheet.isOpen(),
    });
    return true;
  }

  // Ritorna true se l'azione è già partita (la carta resta dove è stata lasciata)
  function playDropped(iid, def, key) {
    const my = me();
    if (def.type === 'spell') return showSpellOptions(iid, def, { direct: true }) === true;
    // Trono ed Eroi lasciati su una Regione: si sceglie solo fra i suoi Guerrieri
    const region = key === 'field' ? null : key;
    if (def.id === 'trono') {
      const ws = region ? zoneWarriors(my, region) : DragPlay.warriorsOf(my);
      if (ws.length === 1) {
        sendAction('play_building', { instance_id: iid, target_warrior_iid: ws[0].instance_id });
        return true;
      }
      showTronoPlayOptions(iid, def, region);
      return false;
    }
    if (def.type === 'building') {
      sendAction('play_building', { instance_id: iid });
      return true;
    }
    if (def.subtype !== 'hero') {
      sendAction('play_warrior', { instance_id: iid, region: key });
      return true;
    }
    // Eroe: se in campo c'è una sola Recluta che evolve in lui si gioca subito,
    // altrimenti si sceglie quale
    const recruits = (region ? zoneWarriors(my, region) : DragPlay.warriorsOf(my)).filter(w => {
      const d = getCardDef(w.instance_id);
      return d && d.evolves_into === def.id;
    });
    if (recruits.length === 1) {
      sendAction('evolve', { recruit_instance_id: recruits[0].instance_id, hero_instance_id: iid });
      return true;
    }
    showHeroPlayOptions(iid, def, region);
    return false;
  }

  // Perché la carta in mano ora non si può giocare (Mana/Maghe, dal server), o null
  function playError(iid) {
    const my = me();
    return (my && my.play_errors && my.play_errors[iid]) || null;
  }


  // Trono: richiede la scelta immediata del Guerriero a cui assegnarlo
  // (region: solo fra i Guerrieri di quella Regione)
  function showTronoPlayOptions(iid, def, region = null) {
    const my = me();
    const warriors = my ? getAllWarriors(my) : [];
    if (warriors.length === 0) {
      Toast.show('Non hai nessun Guerriero in campo a cui assegnare il Trono.', 'error');
      return;
    }
    pickWarrior({
      title: `Costruisci ${def.name}`,
      subtitle: "Scegli il Guerriero a cui assegnarlo: completato, ne rende sempre attivo l'effetto Orda",
      players: [my],
      filter: (w, p, zoneKey) => !region || zoneKey === region,
      note: (w) => { const d = getCardDef(w.instance_id); return d && d.horde_effect ? null : 'Nessun effetto Orda'; },
      onPick: (w) => sendAction('play_building', { instance_id: iid, target_warrior_iid: w.instance_id }),
    });
  }

  function showHeroPlayOptions(iid, def, region = null) {
    const my = me();
    pickWarrior({
      title: `Evolvi in ${def.name}`,
      subtitle: 'La Recluta diventa Eroe e ne eredita le carte assegnate',
      players: [my],
      filter: (w, p, zoneKey) => {
        const d = getCardDef(w.instance_id);
        return !!d && d.evolves_into === def.id && (!region || zoneKey === region);
      },
      empty: `Nessuna Recluta compatibile in campo per evolvere ${def.name}.`,
      onPick: (w) => sendAction('evolve', { recruit_instance_id: w.instance_id, hero_instance_id: iid }),
    });
  }

  // -- Magie ------------------------------------------------------------------

  // Giocate che non consumano Azioni (stesse regole di play_spell/play_building/
  // complete_building): carta eterea, Incantesimi a costo 1 con l'Orda di Madeleine,
  // Costruzioni giocate con l'Orda di Faust o completate con quella di Joseph,
  // Cardo con Decumano, completamento di Velocemento. Parità con il desktop.
  function hasEffect(player, type) {
    return (player.active_effects || []).some(e => e.type === type);
  }

  function isFreePlay(player, iid) {
    const def = getCardDef(iid);
    if (!def) return false;
    if (player.ethereal_card === iid) return true;
    if (def.type === 'building') return hasEffect(player, 'faust_free_play_building');
    return def.type === 'spell' && def.school === 'incantesimo' && def.cost === 1 &&
      hasEffect(player, 'madeleine_free_action');
  }

  function isFreeComplete(player, b) {
    const buildings = player.field.village.buildings || [];
    return player.ethereal_complete === b.instance_id ||
      (b.base_card_id === 'cardo' && buildings.some(x => x.base_card_id === 'decumano')) ||
      hasEffect(player, 'joseph_free_complete_building');
  }

  function hasFreePlays(player) {
    return (player.hand || []).some(iid => isFreePlay(player, iid));
  }

  function computeSpellProdigy(def) {
    const my = me();
    if (!my || !def) return false;
    const all = getAllWarriors(my);
    // Prodigio: almeno tante Maghe quanto il costo, di cui almeno una della Scuola
    const mages = all.map(w => getCardDef(w.instance_id)).filter(d => d && d.species === 'maga');
    return mages.length >= def.cost && mages.some(d => d.school === def.school);
  }

  function getAllWarriors(player) {
    return [
      ...(player.field.vanguard || []),
      ...(player.field.bastion_left.warriors || []),
      ...(player.field.bastion_right.warriors || []),
    ];
  }

  // opts.direct: la Magia è stata trascinata in campo, quindi senza bersagli si
  // lancia subito, senza conferma (e la funzione ritorna true)
  function showSpellOptions(iid, def, opts = {}) {
    const opponents = currentState.players.filter(p => p.id !== myPlayerId && p.lives > 0);
    const prodigy = computeSpellProdigy(def);

    if (def.id === 'telecinesi') { showTelecinesiOptions(iid, def, prodigy); return; }

    if (def.id === 'plasmattone' || def.id === 'plasmarmo') {
      const my = me();
      const needPicker = def.id === 'plasmarmo' || (def.id === 'plasmattone' && prodigy);
      pickBastion({
        title: `${def.name} — scegli un tuo Bastione`,
        players: [my],
        filter: (p, side) => (bastionOf(p, side).wall_count ?? 0) > 0,
        empty: 'Nessun Muro nei tuoi Bastioni.',
        onPick: (p, side) => {
          if (needPicker) {
            showSpellWallPicker(bastionOf(my, side).walls || [], side, iid, 0);
          } else {
            sendAction('play_spell', { instance_id: iid, bastion_side: side });
          }
        },
      });
      return;
    }

    if (def.id === 'arrampicarta') {
      const my = me();
      if (getAllWarriors(my).length === 0) { Toast.show('Non hai nessun Guerriero in campo a cui assegnare un Muro.', 'error'); return; }
      pickBastion({
        title: `${def.name} — scegli un tuo Bastione`,
        subtitle: 'Poi scegli il Muro e il Guerriero a cui assegnarlo',
        players: [my],
        filter: (p, side) => (bastionOf(p, side).wall_count ?? 0) > 0,
        empty: 'Nessun Muro nei tuoi Bastioni.',
        onPick: (p, side) => showArrampicartaWallPicker(bastionOf(my, side).walls || [], side, iid, 0),
      });
      return;
    }

    if (def.id === 'cambiamente') {
      pickWarrior({
        title: `${def.name} — scegli un Guerriero`,
        players: opponents,
        empty: 'Nessun Guerriero avversario disponibile.',
        onPick: (w, p) => sendAction('play_spell', { instance_id: iid, target_player_id: p.id, target_warrior_iid: w.instance_id }),
      });
      return;
    }

    if (def.id === 'equipotenza') {
      pickWarrior({
        title: `${def.name} — scegli un tuo Guerriero`,
        subtitle: 'ATT e DIF diventano pari al valore maggiore dei due',
        players: [me()],
        empty: 'Non hai nessun Guerriero in campo.',
        onPick: (ownW) => {
          if (!prodigy) { sendAction('play_spell', { instance_id: iid, own_warrior_iid: ownW.instance_id }); return; }
          const shown = pickWarrior({
            title: `${def.name} — scegli un Guerriero qualsiasi`,
            subtitle: 'Prodigio: ATT e DIF diventano pari al valore minore dei due',
            onPick: (w) => sendAction('play_spell', { instance_id: iid, own_warrior_iid: ownW.instance_id, enemy_warrior_iid: w.instance_id }),
          });
          if (!shown) sendAction('play_spell', { instance_id: iid, own_warrior_iid: ownW.instance_id });
        },
      });
      return;
    }

    if (def.id === 'cuordipietra') { showCuordipietraOptions(iid, def, prodigy); return; }

    if (def.id === 'bastioncontrario') { showBastioncontrarioOptions(iid, def, prodigy); return; }

    if (def.id === 'regicidio') { showRegicidioOptions(iid, def, prodigy); return; }

    if (def.id === 'malcomune') {
      pickWarrior({
        title: `${def.name} — scegli un tuo Guerriero`,
        subtitle: (prodigy ? 'Prodigio: il tuo Guerriero resta in campo' : 'Il Guerriero scelto verrà scartato')
          + '. Ogni avversario ne scarta uno della stessa Specie',
        players: [me()],
        note: (w) => { const d = getCardDef(w.instance_id); return d && d.species ? `Specie: ${capitalize(d.species)}` : null; },
        empty: 'Non hai nessun Guerriero in campo.',
        onPick: (w) => sendAction('play_spell', { instance_id: iid, own_warrior_iid: w.instance_id }),
      });
      return;
    }

    const spellsNeedingTarget = ['ardolancio', 'incendifesa'];
    if (!spellsNeedingTarget.includes(def.id) || opponents.length === 0) {
      if (opts.direct) {
        sendAction('play_spell', { instance_id: iid });
        return true;
      }
      const effText = prodigy && def.prodigy_effect
        ? (def.prodigy_is_additive ? `${def.base_effect}<br><b style="color:var(--gold-light)">Prodigio:</b> ${def.prodigy_effect}` : `<b style="color:var(--gold-light)">Prodigio:</b> ${def.prodigy_effect}`)
        : (def.base_effect || '');
      Sheet.confirm(`Lancia ${def.name}`, `Costo: <b>${def.cost} Maghe</b><br>${effText}`,
        () => sendAction('play_spell', { instance_id: iid }),
        { yesLabel: 'Lancia' });
      return;
    }

    pickBastion({
      title: `${def.name} — scegli il Bastione bersaglio`,
      players: opponents,
      onPick: (p, side) => sendAction('play_spell', { instance_id: iid, target_player_id: p.id, target_bastion_side: side }),
    });
  }

  function showCuordipietraOptions(iid, def, prodigy) {
    const opponents = currentState.players.filter(p => p.id !== myPlayerId && p.lives > 0);
    pickWarrior({
      title: `${def.name} — scegli un Guerriero`,
      subtitle: prodigy ? '' : 'Solo Reclute (con il Prodigio anche gli Eroi)',
      players: opponents,
      filter: (w) => prodigy || w.subtype === 'recruit',
      empty: prodigy ? 'Nessun Guerriero avversario disponibile.' : 'Nessuna Recluta avversaria disponibile.',
      onPick: (w, p) => {
        const targetPlayerId = p.id;
        const targetWarriorIid = w.instance_id;
        // Base: il Guerriero diventa Muro in un Bastione del suo proprietario; Prodigio: in uno tuo
        pickBastion({
          title: `${def.name} — dove diventa Muro ${w.name}?`,
          players: [prodigy ? me() : p],
          onPick: (bp, destSide) => sendAction('play_spell', {
            instance_id: iid,
            target_player_id: targetPlayerId,
            target_warrior_iid: targetWarriorIid,
            dest_bastion_side: destSide,
          }),
        });
      },
    });
  }

  function showBastioncontrarioOptions(iid, def, prodigy) {
    if (!prodigy) {
      pickPlayer({
        title: `${def.name} — scegli un giocatore`,
        subtitle: 'I suoi due Bastioni si scambiano i Muri',
        onPick: (p) => sendAction('play_spell', { instance_id: iid, player1_id: p.id }),
      });
      return;
    }
    pickBastion({
      title: `${def.name} — primo Bastione`,
      subtitle: 'Prodigio: due Bastioni qualsiasi si scambiano i Muri',
      onPick: (p1, s1) => {
        const sideName = s1 === 'left' ? 'Sinistro' : 'Destro';
        pickBastion({
          title: `${def.name} — secondo Bastione`,
          subtitle: p1.id === myPlayerId
            ? `Scambierà i Muri con il tuo Bastione ${sideName}`
            : `Scambierà i Muri con il Bastione ${sideName} di ${p1.name}`,
          filter: (p2, s2) => !(p2.id === p1.id && s2 === s1),
          onPick: (p2, s2) => sendAction('play_spell', { instance_id: iid, player1_id: p1.id, side1: s1, player2_id: p2.id, side2: s2 }),
        });
      },
    });
  }

  function showRegicidioOptions(iid, def, prodigy) {
    pickBuilding({
      title: `${def.name} — scegli un Trono`,
      subtitle: prodigy ? 'Prodigio: verrà scartato anche il Guerriero a cui è assegnato' : '',
      filter: (b) => b.base_card_id === 'trono',
      note: (b, p) => {
        if (!b.assigned_warrior) return 'Non assegnato';
        const warrior = getAllWarriors(p).find(w => w.instance_id === b.assigned_warrior);
        return `Assegnato a ${warrior ? (warrior.name || warrior.base_card_id) : 'un Guerriero'}`;
      },
      empty: 'Non ci sono Troni in campo.',
      onPick: (b, p) => sendAction('play_spell', { instance_id: iid, target_player_id: p.id, target_trono_iid: b.instance_id }),
    });
  }

  function showTelecinesiOptions(iid, def, prodigy) {
    const my = me();
    const alive = currentState.players.filter(p => p.lives > 0);
    const wallCount = (p, side) => bastionOf(p, side).wall_count ?? 0;

    function pickCount(maxWalls, onCount) {
      const rows = [];
      for (let i = 1; i <= Math.min(3, maxWalls); i++) rows.push({ name: `${i} ${i > 1 ? 'Muri' : 'Muro'}`, value: i });
      pickGrouped({
        title: 'Telecinesi — quanti Muri?',
        subtitle: 'I Muri spostati sono scelti a caso',
        groups: [{ zones: [{ rows }] }],
        onPick: (n) => onCount(n),
      });
    }

    if (!prodigy) {
      pickBastion({
        title: 'Telecinesi — Bastione di partenza',
        subtitle: "I Muri si spostano nell'altro tuo Bastione",
        players: [my],
        filter: (p, side) => wallCount(p, side) > 0,
        empty: 'Nessun Muro nei tuoi Bastioni.',
        onPick: (p, srcSide) => {
          const destSide = srcSide === 'left' ? 'right' : 'left';
          pickCount(wallCount(my, srcSide), (count) => {
            sendAction('play_spell', { instance_id: iid, source_side: srcSide, dest_side: destSide, count });
          });
        },
      });
      return;
    }

    function adjacentKeys(playerId, side) {
      const n = alive.length;
      const idx = alive.findIndex(p => p.id === playerId);
      const adj = [`${playerId}:${side === 'left' ? 'right' : 'left'}`];
      if (side === 'right') adj.push(`${alive[(idx + 1) % n].id}:left`);
      else adj.push(`${alive[(idx - 1 + n) % n].id}:right`);
      return new Set(adj);
    }

    pickBastion({
      title: 'Telecinesi — Bastione di partenza',
      subtitle: 'Prodigio: da un Bastione qualsiasi a uno adiacente',
      filter: (p, side) => wallCount(p, side) > 0,
      empty: 'Nessun Muro disponibile.',
      onPick: (src, srcSide) => {
        const adj = adjacentKeys(src.id, srcSide);
        pickBastion({
          title: 'Telecinesi — Bastione di arrivo',
          subtitle: 'Solo i Bastioni adiacenti a quello di partenza',
          filter: (p, side) => adj.has(`${p.id}:${side}`),
          onPick: (dst, dstSide) => pickCount(wallCount(src, srcSide), (count) => {
            sendAction('play_spell', {
              instance_id: iid,
              source_player_id: src.id, source_side: srcSide,
              dest_player_id: dst.id, dest_side: dstSide,
              count,
            });
          }),
        });
      },
    });
  }

  // Selettore muro per Plasmattone prodigio / Plasmarmo (slideshow)
  function showSpellWallPicker(walls, side, spellIid, idx) {
    if (!walls.length) return;
    const iid = walls[idx];
    const def = getCardDef(iid);
    preloadCardImages([walls[idx - 1], walls[idx + 1]]);
    showCardNavSheet({
      title: def ? def.name : iid,
      subtitle: `Muro ${idx + 1} di ${walls.length}`,
      def,
      pos: { idx, total: walls.length },
      onPrev: idx > 0 ? () => showSpellWallPicker(walls, side, spellIid, idx - 1) : null,
      onNext: idx < walls.length - 1 ? () => showSpellWallPicker(walls, side, spellIid, idx + 1) : null,
      footer: [{
        label: '✓ Scegli questo Muro',
        className: 'mbtn-gold',
        onClick: () => {
          Sheet.close(true);
          sendAction('play_spell', { instance_id: spellIid, bastion_side: side, wall_instance_id: iid });
        },
      }],
    });
  }

  // Selettore muro per Arrampicarta, seguito dalla scelta del Guerriero a cui assegnarlo
  function showArrampicartaWallPicker(walls, side, spellIid, idx) {
    if (!walls.length) return;
    const iid = walls[idx];
    const def = getCardDef(iid);
    preloadCardImages([walls[idx - 1], walls[idx + 1]]);
    showCardNavSheet({
      title: def ? def.name : iid,
      subtitle: `Muro ${idx + 1} di ${walls.length}`,
      def,
      pos: { idx, total: walls.length },
      onPrev: idx > 0 ? () => showArrampicartaWallPicker(walls, side, spellIid, idx - 1) : null,
      onNext: idx < walls.length - 1 ? () => showArrampicartaWallPicker(walls, side, spellIid, idx + 1) : null,
      footer: [{
        label: '✓ Scegli questo Muro',
        className: 'mbtn-gold',
        onClick: () => {
          Sheet.close(true);
          showArrampicartaWarriorPicker(spellIid, side, iid);
        },
      }],
    });
  }

  function showArrampicartaWarriorPicker(spellIid, wallSide, wallIid) {
    pickWarrior({
      title: 'Arrampicarta — assegna il Muro a un Guerriero',
      players: [me()],
      onPick: (w) => sendAction('play_spell', {
        instance_id: spellIid,
        bastion_side: wallSide,
        wall_instance_id: wallIid,
        warrior_iid: w.instance_id,
      }),
    });
  }

  // Precarica le immagini delle carte indicate (usato per le carte adiacenti
  // nella navigazione, così lo scorrimento non aspetta la rete)
  function preloadCardImages(iids) {
    (iids || []).forEach(iid => {
      if (!iid) return;
      const def = getCardDef(iid);
      if (def) Render.preloadCardImage(def.id);
    });
  }

  // Corpo degli sheet di una sola carta: come nel catalogo niente intestazione
  // (nome e tipo stanno già sulla carta), solo una nota sotto se serve
  // (Costruzioni: Costruzione Completa / Incompleta).
  function cardSheetBody(def, ctx, note = '') {
    const body = [Render.cardViewNode(def, ctx)];
    if (note) body.push(el('div', { className: 'card-note' }, [note]));
    return body;
  }

  // Sheet carta con navigazione precedente/successiva

  function showCardNavSheet({ title, subtitle, note, def, ctx = {}, pos, onPrev, onNext, footer = [], refresh = null }) {
    const body = [Render.cardViewNode(def, ctx)];
    if (note) body.push(el('div', { className: 'card-note' }, [note]));
    if (onPrev || onNext) {
      const nav = el('div', { className: 'card-nav', style: 'justify-content:center' });
      // ︎ forza la resa testuale 2D (come ❤︎): i glifi ⮜⮞ non esistono nei font iOS
      const prevBtn = el('button', { className: 'nav-btn' }, ['‹']);
      prevBtn.disabled = !onPrev;
      prevBtn.addEventListener('click', () => { haptic(); onPrev && onPrev(); });
      const posEl = el('span', { className: 'nav-pos' }, [pos ? `${pos.idx + 1} / ${pos.total}` : '']);
      const nextBtn = el('button', { className: 'nav-btn' }, ['›']);
      nextBtn.disabled = !onNext;
      nextBtn.addEventListener('click', () => { haptic(); onNext && onNext(); });
      nav.append(prevBtn, posEl, nextBtn);
      body.push(nav);
    }
    // Niente «Chiudi»: lo sheet di una carta si chiude trascinandolo in basso
    Sheet.open({ title, subtitle, body, footer, refresh });
  }

  // ---------------------------------------------------------------------------
  // Muri
  // ---------------------------------------------------------------------------

  // Dopo ogni ridisegno della mano: le carte girate restano girate (senza
  // rifare il giro); quelle uscite dalla mano si dimenticano
  function applyWallFlips() {
    const inHand = new Set();
    document.querySelectorAll('#hand .card').forEach(card => {
      const iid = card.dataset.instanceId;
      inHand.add(iid);
      if (wallFlips.has(iid)) CardArt.flipWall(card, true, true);
    });
    [...wallFlips].forEach(iid => { if (!inHand.has(iid)) wallFlips.delete(iid); });
  }

  // Altre carte girate in mano, le più vicine, da impilare sotto `card` e posare con lei: quante
  // ne restano nell'Azione dei Muri aperta, altrimenti fino a 3 con una nuova
  function wallStack(card) {
    const my = me();
    if (!my || !isMyTurn() || currentState.phase !== 'action') return [];
    const cap = my.wall_slots > 0 ? my.wall_slots : my.actions_remaining > 0 ? 3 : 0;
    // Le più vicine in mano a quella premuta
    const cx = c => { const r = c.getBoundingClientRect(); return r.left + r.width / 2; };
    const x0 = cx(card);
    return [...document.querySelectorAll('#hand .card')]
      .filter(c => c !== card && wallFlips.has(c.dataset.instanceId))
      .sort((c1, c2) => Math.abs(cx(c1) - x0) - Math.abs(cx(c2) - x0))
      .slice(0, Math.max(0, cap - 1));
  }

  // Carta girata trascinata in un Bastione: diventa subito un Muro (con le
  // carte impilate sotto, extras, tutte nello stesso Bastione)
  function startFlippedWallDrag(card, x, y, extras = []) {
    const my = me();
    const err = !isMyTurn() ? 'Non è il tuo turno.'
      : currentState.phase !== 'action' ? 'I Muri si alzano nella fase Azioni.'
      : !(my && (my.actions_remaining > 0 || my.wall_slots > 0)) ? 'Azioni esaurite per questo turno.'
      : null;
    if (err) { Toast.show(err, 'error'); return false; }
    const iids = [card, ...extras].map(c => c.dataset.instanceId);
    const zones = ['left', 'right'].map(side => ({ ...dropZone(`bastion_${side}`), key: side }));
    DragPlay.start(card, x, y, {
      zones, lift: 0.5, scale: DRAG_SCALE, extras,
      onDrop: side => {
        haptic();
        sendAction('add_wall', { walls: iids.map(iid => ({ instance_id: iid, bastion: side })) });
        return true;
      },
    });
    return true;
  }

  // ---------------------------------------------------------------------------
  // Completa costruzione
  // ---------------------------------------------------------------------------

  // Orda di Reinhold: Costruzioni giocate e completate costano meno
  function reinholdDiscount(player) {
    return (player.active_effects || [])
      .filter(e => e.type === 'reinhold_building_discount')
      .reduce((sum, e) => sum + (e.discount || 0), 0);
  }

  function costLabel(cost, discount) {
    const eff = Math.max(0, cost - discount);
    return eff !== cost ? `${cost}→${eff}` : `${cost}`;
  }

  // Costruzioni del Villaggio che ora si possono completare (dal server:
  // complete_errors, null = completabile)
  function completableBuildings(player) {
    const errs = (player && player.complete_errors) || {};
    return Object.keys(errs).filter(iid => !errs[iid]);
  }

  // ---------------------------------------------------------------------------
  // Sheet: bastioni miei
  // ---------------------------------------------------------------------------

  // Finestre delle Regioni, mie e altrui, tutte uguali: titolo, statistiche
  // (come sulla tavola), poi le carte o una nota se la Regione è vuota
  const _maxOf = (ws, k) => (ws.length ? Math.max(...ws.map(w => w[k] || 0)) : 0);
  function regionStatsHTML(region, field) {
    if (region === 'vanguard') {
      const ws = field.vanguard || [];
      return Board.statsRow([
        { kind: 'dia', n: _maxOf(ws, 'att'), label: 'ATT' },
        { kind: 'dia', n: _maxOf(ws, 'git'), label: 'GIT' },
      ]);
    }
    if (region === 'village') {
      const bs = ((field.village && field.village.buildings) || []).filter(b => !b.assigned_warrior);
      const done = bs.filter(b => b.completed).length;
      return Board.statsRow([
        { kind: 'tower', n: bs.length - done, label: 'Incomplete' },
        { kind: 'tower', n: done, done: true, label: 'Complete' },
      ]);
    }
    const b = region === 'bastion_left' ? field.bastion_left : field.bastion_right;
    const ws = b.warriors || [];
    return Board.statsRow([
      { kind: 'wall', n: b.wall_count ?? (b.walls || []).length, label: 'Muri' },
      { kind: 'dia', n: _maxOf(ws, 'dif'), label: 'DIF' },
      { kind: 'dia', n: _maxOf(ws, 'git'), label: 'GIT' },
    ]);
  }
  const regionEmpty = text => el('div', { className: 'sheet-note region-empty' }, [text]);

  function openBastionSheet(side) {
    const my = me();
    if (!my) return;
    const bastion = side === 'left' ? my.field.bastion_left : my.field.bastion_right;
    const walls = bastion.walls || [];
    const warriors = bastion.warriors || [];
    const sideName = side === 'left' ? 'Sinistro' : 'Destro';

    const body = [regionStatsHTML(`bastion_${side}`, my.field)];
    if (walls.length === 0 && warriors.length === 0) {
      body.push(regionEmpty('Bastione vuoto. Aggiungi Muri o schiera Guerrieri qui.'));
    }

    // Come per gli avversari: prima la pila dei Muri, poi i Guerrieri. I miei
    // Muri si possono guardare: toccando la pila se ne apre l'elenco
    if (walls.length > 0 || warriors.length > 0) {
      const row = el('div', { className: 'sheet-cards' });
      if (walls.length > 0) {
        const deck = Render.deckNode('wall', walls.length);
        deck.classList.add('clickable');
        deck.addEventListener('click', () => { haptic(); showMyWallSheet(walls, side, 0); });
        row.appendChild(deck);
      }
      warriors.forEach(w => {
        const mini = Render.warriorMini(w);
        mini.addEventListener('click', () => { haptic(); openFieldWarriorSheet(w.instance_id); });
        row.appendChild(mini);
      });
      body.push(row);
    }

    Sheet.open({
      title: `Il tuo Bastione ${sideName}`,
      body,
      refresh: () => openBastionSheet(side),
    });
  }

  function showMyWallSheet(walls, side, idx) {
    const iid = walls[idx];
    const def = getCardDef(iid);
    preloadCardImages([walls[idx - 1], walls[idx + 1]]);
    showCardNavSheet({
      title: `${def ? def.name : iid}`,
      subtitle: 'Questa carta è un Muro: assorbe 1 Danno in Battaglia.',
      def,
      pos: { idx, total: walls.length },
      onPrev: idx > 0 ? () => showMyWallSheet(walls, side, idx - 1) : null,
      onNext: idx < walls.length - 1 ? () => showMyWallSheet(walls, side, idx + 1) : null,
      footer: [],
      // Il Muro può essere caduto: si ritrova per instance id nel Bastione attuale
      refresh: () => {
        const now = (side === 'left' ? me().field.bastion_left : me().field.bastion_right).walls || [];
        if (now.includes(iid)) showMyWallSheet(now, side, now.indexOf(iid));
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Sheet: guerriero in campo (mio)
  // ---------------------------------------------------------------------------

  function findMyWarrior(iid) {
    const my = me();
    if (!my) return null;
    const zones = [
      { key: 'vanguard', label: 'Avanscoperta', list: my.field.vanguard || [] },
      { key: 'bastion_left', label: 'Bastione Sin.', list: my.field.bastion_left.warriors || [] },
      { key: 'bastion_right', label: 'Bastione Des.', list: my.field.bastion_right.warriors || [] },
    ];
    for (const z of zones) {
      const w = z.list.find(w => w.instance_id === iid);
      if (w) return { warrior: w, zone: z.key, zoneLabel: z.label };
    }
    return null;
  }

  function openFieldWarriorSheet(iid) {
    const found = findMyWarrior(iid);
    if (!found) return;
    const { warrior: w, zone } = found;
    const def = getCardDef(iid);
    const canMove = isMyTurn() && currentState.phase === 'schieramento';

    const footer = [];
    const hordeButton = w.horde_active && def ? HORDE_BUTTONS[def.horde_effect_id] : null;
    if (hordeButton) {
      footer.push({
        label: hordeButton.label,
        className: 'mbtn-warn',
        disabled: !hordeButton.ready(me()),
        onClick: () => { Sheet.close(true); hordeButton.onClick(); },
      });
    }
    if (w.evolved_from) {
      footer.push({
        label: 'Recluta',
        onClick: () => { Sheet.close(true); openRecruitSheet(w.evolved_from, w.name || iid, () => openFieldWarriorSheet(iid)); },
      });
    }
    if (w.assigned_cards && w.assigned_cards.some(ac => ac.type !== 'wall')) {
      footer.push({
        label: 'Carte assegnate',
        onClick: () => { Sheet.close(true); openAssignedCardsSheet(iid, myPlayerId, 0, () => openFieldWarriorSheet(iid)); },
      });
    }
    if (w.assigned_cards && w.assigned_cards.some(ac => ac.type === 'wall')) {
      footer.push({
        label: 'Muri assegnati',
        onClick: () => { Sheet.close(true); openAssignedWallSheet(iid, myPlayerId, 0, () => openFieldWarriorSheet(iid)); },
      });
    }
    footer.push({
      label: '⇄ Riposiziona',
      className: 'mbtn-gold',
      disabled: !canMove,
      onClick: () => {
        Sheet.close(true);
        pickRegion({
          title: `Sposta ${w.name || ''}`,
          exclude: zone,
          onPick: (dest) => sendAction('reposition', { warrior_instance_id: iid, destination: dest }),
        });
      },
    });

    Sheet.open({
      body: cardSheetBody(def, { att: w.att, git: w.git, dif: w.dif, instanceId: iid }),
      footer,
      refresh: () => openFieldWarriorSheet(iid),
    });
  }

  // ---------------------------------------------------------------------------
  // Sheet: avanscoperta (mia)
  // ---------------------------------------------------------------------------

  function openVanguardSheet() {
    const my = me();
    if (!my) return;
    const warriors = my.field.vanguard || [];
    const body = [regionStatsHTML('vanguard', my.field)];
    if (warriors.length === 0) {
      body.push(regionEmpty('Nessun Guerriero in Avanscoperta. Senza di loro non puoi attaccare in Battaglia.'));
    }

    if (warriors.length > 0) {
      const row = el('div', { className: 'sheet-cards' });
      warriors.forEach(w => {
        const mini = Render.warriorMini(w);
        mini.addEventListener('click', () => { haptic(); openFieldWarriorSheet(w.instance_id); });
        row.appendChild(mini);
      });
      body.push(row);
    }

    Sheet.open({
      title: 'La tua Avanscoperta',
      body,
      refresh: openVanguardSheet,
    });
  }

  // ---------------------------------------------------------------------------
  // Sheet: villaggio (mio)
  // ---------------------------------------------------------------------------

  function openVillageSheet() {
    const my = me();
    if (!my) return;
    // Le Costruzioni assegnate a un Guerriero (es. Trono) sono mostrate sul Guerriero, non qui
    const buildings = (my.field.village.buildings || []).filter(b => !b.assigned_warrior);
    const body = [regionStatsHTML('village', my.field)];
    if (buildings.length === 0) {
      body.push(regionEmpty('Nessuna Costruzione nel Villaggio. Giocale dalla mano nella fase Azioni.'));
    }

    if (buildings.length > 0) {
      const row = el('div', { className: 'sheet-cards' });
      buildings.forEach(b => {
        // Bordo bianco: completabile gratis (Prodigio di Velocemento)
        const mini = Render.buildingMini(b, my.ethereal_complete === b.instance_id);
        mini.addEventListener('click', () => { haptic(); openBuildingSheet(b.instance_id); });
        row.appendChild(Render.lyingSlot(mini));
      });
      body.push(row);
    }

    Sheet.open({
      title: 'Il tuo Villaggio',
      body,
      refresh: openVillageSheet,
    });
  }

  function openBuildingSheet(iid) {
    const my = me();
    const b = (my.field.village.buildings || []).find(x => x.instance_id === iid);
    if (!b) return;
    const def = getCardDef(iid);
    const turnOk = isMyTurn();

    const completionLabel = costLabel(def ? def.completion_cost : 0, reinholdDiscount(my));
    const isEth = my.ethereal_complete === iid;

    const footer = [];

    if (def && def.id === 'arena') {
      footer.push({
        label: 'Attiva Arena',
        className: 'mbtn-warn',
        disabled: !canActivateArena(iid),
        onClick: () => { Sheet.close(true); showArenaFlow(iid); },
      });
    }

    if (!b.completed) {
      footer.push({
        label: isEth ? '✧ Completa gratis' : `Completa (${completionLabel} Mana)`,
        className: 'mbtn-gold',
        disabled: !turnOk,
        onClick: () => { Sheet.close(true); sendAction('complete_building', { building_instance_id: iid }); },
      });
    }

    Sheet.open({
      body: cardSheetBody(def, { completed: b.completed, completionCostLabel: completionLabel, instanceId: iid },
        b.completed ? 'Costruzione Completa' : 'Costruzione Incompleta'),
      footer,
      refresh: () => openBuildingSheet(iid),
    });
  }

  // -- Selettori ------------------------------------------------------------------
  // Uno sheet comune diviso in gruppi (giocatore, oppure "Selezionabili" /
  // "Resto del mazzo") e sottosezioni (Regione, tipo di carta). Tutte le scelte di
  // Guerrieri, Bastioni, Costruzioni e carte passano di qui, così hanno lo stesso
  // aspetto. Parità con Renderer.showPicker & co. del client desktop.

  // Simboli monocromi di Regione, come sul desktop (spade e scudo). Sono SVG e non
  // caratteri perché sui telefoni ︎ non basta: senza un glifo testuale nei
  // font di sistema (lo scudo su iOS) il carattere torna un'emoji a colori.
  // Usano currentColor, quindi prendono il colore del testo che li contiene.
  const REGION_SVG = {
    vanguard: '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path d="M4 4l11 11M20 4L9 15"/><path d="M12.5 17.5l5-5M6.5 12.5l5 5"/><path d="M16 16l4 4M8 16l-4 4"/></svg>',
    bastion: '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">'
      + '<path d="M12 2.5l8 3v6c0 5-3.4 8.6-8 10-4.6-1.4-8-5-8-10v-6z"/></svg>',
  };
  const ICON_VANGUARD = 'svg:vanguard';
  const ICON_BASTION  = 'svg:bastion';

  // Nodo per un'icona dei selettori: 'svg:<nome>' → SVG di REGION_SVG, altrimenti testo
  function iconNode(icon) {
    if (typeof icon === 'string' && icon.startsWith('svg:')) {
      const span = el('span', { className: 'region-svg' });
      span.innerHTML = REGION_SVG[icon.slice(4)] || '';
      return span;
    }
    return icon;
  }

  const PICKER_ZONES = [
    { key: 'vanguard',      icon: ICON_VANGUARD, label: 'Avanscoperta' },
    { key: 'bastion_left',  icon: ICON_BASTION,  label: 'Bastione Sinistro', side: 'left' },
    { key: 'bastion_right', icon: ICON_BASTION,  label: 'Bastione Destro',   side: 'right' },
  ];
  const TARGET_TAG = 'Possibile Bersaglio';

  function zoneWarriors(p, zoneKey) {
    return zoneKey === 'vanguard' ? (p.field.vanguard || []) : (p.field[zoneKey].warriors || []);
  }

  function bastionOf(p, side) {
    return side === 'left' ? p.field.bastion_left : p.field.bastion_right;
  }

  // Giocatori vivi in ordine di posto, partendo da me.
  function playersFromMe() {
    const ps = currentState.players;
    const i = Math.max(0, ps.findIndex(p => p.id === myPlayerId));
    return [...ps.slice(i), ...ps.slice(0, i)].filter(p => (p.lives ?? 0) > 0);
  }

  // Chiavi "playerId:side" dei Bastioni avversari che posso attaccare
  function targetKeys() {
    return new Set(myAttackTargets().map(t => `${t.player.id}:${t.side}`));
  }

  const playerHead = (p) => (p.id === myPlayerId ? 'Tu' : p.name);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  /**
   * Sheet di scelta a gruppi. Il tap su una riga sceglie subito.
   * opts: {
   *   title, subtitle,
   *   groups: [{ head?, zones: [{ icon?, label?, tag?, rows: [row] }] }],
   *     row: { icon?, name, meta?, note?, tag?, value, disabled? }
   *   onPick(value),
   *   locked, cancelLabel (default 'Annulla'; null = nessun bottone), onCancel,
   *   empty: messaggio (toast) se non c'è nessuna riga selezionabile
   * }
   * Ritorna false se non c'è niente da scegliere.
   */
  function pickGrouped(opts) {
    const groups = (opts.groups || []).map(g => ({
      ...g, zones: (g.zones || []).filter(z => z.rows && z.rows.length > 0),
    })).filter(g => g.zones.length > 0);
    const selectable = groups.some(g => g.zones.some(z => z.rows.some(r => !r.disabled)));
    if (!selectable) {
      if (opts.empty) Toast.show(opts.empty, 'error');
      return false;
    }

    const body = groups.map(g => el('div', { className: 'wpick-player' }, [
      g.head ? el('div', { className: 'wpick-player-head' }, [g.head]) : null,
      ...g.zones.map(z => el('div', { className: 'wpick-zone' }, [
        z.label ? el('div', { className: 'wpick-zone-head' }, [
          z.icon ? el('span', { className: 'wpick-zone-icon' }, [iconNode(z.icon)]) : null,
          el('span', { className: 'wpick-zone-name' }, [z.label]),
          z.tag ? el('span', { className: 'wpick-tag' }, [z.tag]) : null,
        ]) : null,
        ...z.rows.map(r => {
          const row = el(r.disabled ? 'div' : 'button', { className: `wpick-row${r.disabled ? ' disabled' : ''}` }, [
            r.icon ? el('span', { className: 'wpick-row-icon' }, [iconNode(r.icon)]) : null,
            el('span', { className: 'wpick-main' }, [
              el('span', { className: 'wpick-name' }, [r.name]),
              r.tag ? el('span', { className: 'wpick-tag' }, [r.tag]) : null,
              r.meta ? el('span', { className: 'wpick-stats' }, [r.meta]) : null,
              r.note ? el('span', { className: 'wpick-note' }, [r.note]) : null,
            ]),
            r.disabled ? null : el('span', { className: 'opt-chevron' }, ['›']),
          ]);
          if (!r.disabled) {
            row.addEventListener('click', () => {
              haptic();
              Sheet.close(true);
              opts.onPick(r.value);
            });
          }
          return row;
        }),
      ])),
    ]));

    const footer = [];
    if (opts.cancelLabel !== null && (!opts.locked || opts.cancelLabel)) {
      footer.push({
        label: opts.cancelLabel || 'Annulla',
        onClick: () => { Sheet.close(true); opts.onCancel && opts.onCancel(); },
      });
    }
    Sheet.open({
      title: opts.title,
      subtitle: opts.subtitle || '',
      body,
      footer,
      locked: opts.locked,
      onClose: opts.onCancel,
    });
    return true;
  }

  // Opzioni comuni ai selettori specializzati, passate così come sono a pickGrouped
  function passthrough(opts) {
    const { title, subtitle, locked, cancelLabel, onCancel, empty } = opts;
    return { title, subtitle, locked, cancelLabel, onCancel, empty };
  }

  /**
   * Guerrieri, divisi per giocatore e per Regione.
   * opts: { players (default: tutti i vivi, io per primo), filter(w, p, zoneKey),
   *         note(w, p, zoneKey), onPick(w, p, zoneKey), + opzioni di pickGrouped }
   */
  function pickWarrior(opts) {
    const players = opts.players || playersFromMe();
    const onlyMe = players.length === 1 && players[0].id === myPlayerId;
    const targets = targetKeys();
    return pickGrouped({
      ...passthrough(opts),
      groups: players.map(p => ({
        head: onlyMe ? null : playerHead(p),
        zones: PICKER_ZONES.map(z => ({
          icon: z.icon,
          label: z.label,
          tag: z.side && targets.has(`${p.id}:${z.side}`) ? TARGET_TAG : null,
          rows: zoneWarriors(p, z.key)
            .filter(w => !opts.filter || opts.filter(w, p, z.key))
            .map(w => ({
              name: w.name || w.base_card_id,
              meta: `ATT ${w.att} · GIT ${w.git} · DIF ${w.dif}`,
              note: opts.note ? opts.note(w, p, z.key) : null,
              value: { w, p, zoneKey: z.key },
            })),
        })),
      })),
      onPick: (v) => opts.onPick(v.w, v.p, v.zoneKey),
    });
  }

  /**
   * Bastioni, divisi per giocatore.
   * opts: { players, filter(p, side), meta(p, side), note(p, side), onPick(p, side), + opzioni di pickGrouped }
   */
  function pickBastion(opts) {
    const players = opts.players || playersFromMe();
    const onlyMe = players.length === 1 && players[0].id === myPlayerId;
    const targets = targetKeys();
    return pickGrouped({
      ...passthrough(opts),
      groups: players.map(p => ({
        head: onlyMe ? null : playerHead(p),
        zones: [{
          rows: ['left', 'right']
            .filter(side => !opts.filter || opts.filter(p, side))
            .map(side => {
              const b = bastionOf(p, side);
              return {
                icon: ICON_BASTION,
                name: `Bastione ${side === 'left' ? 'Sinistro' : 'Destro'}`,
                tag: targets.has(`${p.id}:${side}`) ? TARGET_TAG : null,
                meta: opts.meta ? opts.meta(p, side)
                  : `${plural(b.wall_count ?? 0, 'Muro', 'Muri')} · ${plural((b.warriors || []).length, 'Guerriero', 'Guerrieri')}`,
                note: opts.note ? opts.note(p, side) : null,
                value: { p, side },
              };
            }),
        }],
      })),
      onPick: (v) => opts.onPick(v.p, v.side),
    });
  }

  /** Giocatori (es. Bastioncontrario base): una riga per giocatore con i Muri dei due Bastioni. */
  function pickPlayer(opts) {
    const players = opts.players || playersFromMe();
    return pickGrouped({
      ...passthrough(opts),
      groups: [{ zones: [{ rows: players.map(p => ({
        name: playerHead(p),
        meta: `Sinistro ${p.field.bastion_left.wall_count ?? 0} · Destro ${p.field.bastion_right.wall_count ?? 0} Muri`,
        value: p,
      })) }] }],
      onPick: (p) => opts.onPick(p),
    });
  }

  /**
   * Costruzioni nel Villaggio, divise per giocatore.
   * opts: { players, filter(b, p), meta(b, p), note(b, p), onPick(b, p), + opzioni di pickGrouped }
   */
  function pickBuilding(opts) {
    const players = opts.players || playersFromMe();
    const onlyMe = players.length === 1 && players[0].id === myPlayerId;
    return pickGrouped({
      ...passthrough(opts),
      groups: players.map(p => ({
        head: onlyMe ? null : playerHead(p),
        zones: [{
          label: 'Villaggio',
          rows: (p.field.village.buildings || [])
            .filter(b => !opts.filter || opts.filter(b, p))
            .map(b => {
              const def = getCardDef(b.instance_id);
              return {
                name: def ? def.name : b.base_card_id,
                meta: opts.meta ? opts.meta(b, p) : (b.completed ? 'Completa' : 'Base'),
                note: opts.note ? opts.note(b, p) : null,
                value: { b, p },
              };
            }),
        }],
      })),
      onPick: (v) => opts.onPick(v.b, v.p),
    });
  }

  /** Regione di destinazione di un proprio Guerriero (gioco dalla mano, riposizionamento, Cardo). */
  function pickRegion(opts) {
    return pickGrouped({
      ...passthrough(opts),
      groups: [{ zones: [{ rows: PICKER_ZONES.filter(z => z.key !== opts.exclude).map(z => ({
        icon: z.icon,
        name: z.label,
        note: opts.note ? opts.note(z.key) : null,
        value: z.key,
      })) }] }],
      onPick: (zoneKey) => opts.onPick(zoneKey),
    });
  }

  const CARD_TYPES = [
    { type: 'warrior',  label: 'Guerrieri' },
    { type: 'spell',    label: 'Magie' },
    { type: 'building', label: 'Costruzioni' },
  ];

  // Riga descrittiva di una carta (tipo, Specie/Scuola, costo), senza emoji
  function cardMeta(def) {
    if (!def) return '';
    if (def.type === 'warrior') return `${def.subtype === 'hero' ? 'Eroe' : 'Recluta'} · ${capitalize(def.species)}`;
    if (def.type === 'spell') return `${capitalize(def.school)} · ${plural(def.cost, 'Maga', 'Maghe')}`;
    return `${def.cost} Mana`;
  }

  /**
   * Carte (mano o mazzo), divise per tipo.
   * opts: {
   *   groups: [{ head?, cards: [instance_id], disabled? }]   (oppure cards: [...] per un solo gruppo)
   *   dedupe: raggruppa le copie della stessa carta in una riga "×N" (si sceglie la prima),
   *   note(def, iid), onPick(iid), + opzioni di pickGrouped
   * }
   */
  function pickCard(opts) {
    const srcGroups = opts.groups || [{ cards: opts.cards || [] }];
    return pickGrouped({
      ...passthrough(opts),
      groups: srcGroups.map(g => {
        const entries = [];
        const byBase = new Map();
        g.cards.forEach(iid => {
          const def = getCardDef(iid);
          const key = def ? def.id : iid;
          if (opts.dedupe && byBase.has(key)) { byBase.get(key).count++; return; }
          const entry = { iid, def, count: 1 };
          entries.push(entry);
          if (opts.dedupe) byBase.set(key, entry);
        });
        return {
          head: g.head || null,
          zones: CARD_TYPES.map(t => ({
            label: t.label,
            rows: entries
              .filter(e => (e.def ? e.def.type : 'building') === t.type)
              .sort((a, b) => (a.def ? a.def.name : '').localeCompare(b.def ? b.def.name : ''))
              .map(e => ({
                name: `${e.def ? e.def.name : e.iid}${e.count > 1 ? ` ×${e.count}` : ''}`,
                meta: cardMeta(e.def),
                note: opts.note ? opts.note(e.def, e.iid) : null,
                disabled: !!g.disabled,
                value: e.iid,
              })),
          })),
        };
      }),
      onPick: (iid) => opts.onPick(iid),
    });
  }

  // -- Arena -------------------------------------------------------------------

  function canActivateArena(buildingIid) {
    const my = me();
    if (!my || !isMyTurn()) return false;
    if (currentState.phase !== 'action' || my.actions_remaining < 1) return false;
    const b = (my.field.village.buildings || []).find(x => x.instance_id === buildingIid);
    if (!b || b.arena_available === false) return false;
    const mine = getAllWarriors(my);
    if (mine.length === 0) return false;
    const enemies = currentState.players.filter(p => p.id !== myPlayerId && p.lives > 0);
    return mine.some(ow => enemies.some(en => getAllWarriors(en).some(
      ew => ow.att > ew.att || ow.git > ew.git || ow.dif > ew.dif)));
  }

  function showArenaFlow(buildingIid) {
    const my = me();
    const enemies = currentState.players.filter(p => p.id !== myPlayerId && p.lives > 0);
    const beats = (own, ew) => own.att > ew.att || own.git > ew.git || own.dif > ew.dif;
    const hasTarget = (own) => enemies.some(en => getAllWarriors(en).some(ew => beats(own, ew)));

    pickWarrior({
      title: 'Arena — scegli il tuo campione',
      subtitle: 'Verrà scartato insieme al Guerriero avversario che sconfigge',
      players: [my],
      filter: (w) => hasTarget(w),
      empty: 'Nessun tuo Guerriero ha un bersaglio valido.',
      onPick: (ownW) => {
        pickWarrior({
          title: `Arena — chi sconfigge ${ownW.name}?`,
          subtitle: `Il tuo campione: ATT ${ownW.att} · GIT ${ownW.git} · DIF ${ownW.dif}. Basta una Caratteristica più bassa`,
          players: enemies,
          filter: (ew) => beats(ownW, ew),
          note: (ew) => 'Più debole in ' + ['att', 'git', 'dif']
            .filter(k => ew[k] < ownW[k]).map(k => k.toUpperCase()).join(', '),
          empty: 'Nessun bersaglio valido per questo Guerriero.',
          onPick: (ew, p) => sendAction('arena_activate', {
            building_instance_id: buildingIid,
            own_warrior_iid: ownW.instance_id,
            target_warrior_iid: ew.instance_id,
            target_player_id: p.id,
          }),
        });
      },
    });
  }

  // -- Effetti Orda a pulsante -------------------------------------------------

  // Il pulsante sta nello sheet del Guerriero con l'Orda attiva, ed è acceso quando
  // il server lo dice (fase Azioni, non ancora usato). Parità con HORDE_BUTTONS desktop.
  const HORDE_BUTTONS = {
    decimo_horde: {
      label: 'Prendi Fossato',
      ready: (my) => my.decimo_take_ready,
      onClick: () => openDecimoFlow(),
    },
    giulio_horde: {
      label: 'Cerca Giulio II',
      ready: (my) => my.giulio_search_ready,
      onClick: () => sendAction('giulio_search', {}),
    },
  };

  function openDecimoFlow() {
    const my = me();
    if (!my) return;
    // Giocatori che hanno un Fossato in gioco, io per primo
    const owners = playersFromMe()
      .filter(p => (p.field.village.buildings || []).some(b => b.base_card_id === 'fossato'));
    pickBuilding({
      title: 'Orda di Decimo — scegli un Fossato',
      subtitle: 'Diventa un tuo Muro. Non consuma Azioni',
      players: owners,
      filter: (b) => b.base_card_id === 'fossato',
      empty: 'Nessun Fossato in gioco.',
      onPick: (b, owner) => pickBastion({
        title: 'Orda di Decimo — in quale Bastione?',
        players: [my],
        onPick: (_p, side) => sendAction('decimo_take_fossato', {
          building_instance_id: b.instance_id,
          target_player_id: owner.id,
          bastion: side,
        }),
      }),
    });
  }

  // ---------------------------------------------------------------------------
  // Sheet: avversario
  // ---------------------------------------------------------------------------

  function myAttackTargets() {
    const my = me();
    if (!currentState || !my) return [];
    const players = currentState.players;
    const myIdx = players.findIndex(p => p.id === myPlayerId);
    const n = players.length;
    const guerremoto = (my.active_effects || []).some(e => e.type === 'guerremoto' && e.any_target);

    const seen = new Set();
    const targets = [];
    const push = (idx, side) => {
      const p = players[idx];
      if (!p || p.id === myPlayerId || (p.lives ?? 0) <= 0) return;
      const key = `${p.id}:${side}`;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push({ player: p, playerIndex: idx, side });
    };

    if (guerremoto) {
      players.forEach((p, i) => { push(i, 'left'); push(i, 'right'); });
    } else {
      // Vicini vivi più prossimi: gli eliminati vengono saltati (il cerchio si stringe).
      const nextAlive = d => {
        let j = myIdx;
        for (let k = 0; k < n - 1; k++) {
          j = (j + d + n) % n;
          if ((players[j].lives ?? 0) > 0) return j;
        }
        return -1;
      };
      push(nextAlive(1), 'left');   // il mio B.D. attacca il B.S. del vicino di destra
      push(nextAlive(-1), 'right'); // il mio B.S. attacca il B.D. del vicino di sinistra
    }
    return targets;
  }

  function openOpponentSheet(playerId) {
    const p = currentState.players.find(pp => pp.id === playerId);
    if (!p) return;
    const attackable = new Set(myAttackTargets().filter(t => t.player.id === playerId).map(t => t.side));
    const body = [];

    // Effetti attivi visibili
    const fxItems = Render.activeEffectItems(p);
    if (fxItems.length > 0) {
      body.push(el('div', { className: 'zone-label', style: 'padding:6px 4px' }, ['✧ Effetti']));
      fxItems.forEach(item => {
        body.push(el('div', { className: 'opt-row gold', style: 'pointer-events:none' }, [
          el('span', { className: 'opt-icon' }, ['✧']),
          el('span', { className: 'opt-main' }, [
            el('span', { className: 'opt-label' }, [item.label]),
            el('span', { className: 'opt-sub', style: 'display:block' }, [item.desc]),
          ]),
        ]));
      });
    }

    // Avanscoperta
    body.push(el('div', { className: 'zone-label', style: 'padding:6px 4px' }, ['Avanscoperta']));
    if ((p.field.vanguard || []).length === 0) {
      body.push(el('div', { className: 'sheet-note' }, ['Vuota — non può attaccare.']));
    } else {
      const row = el('div', { className: 'sheet-cards' });
      p.field.vanguard.forEach(w => {
        const mini = Render.warriorMini(w);
        mini.addEventListener('click', () => { haptic(); openEnemyCardSheet(w, p); });
        row.appendChild(mini);
      });
      body.push(row);
    }

    // Bastioni
    [['left', 'Sinistro'], ['right', 'Destro']].forEach(([side, name]) => {
      const bastion = side === 'left' ? p.field.bastion_left : p.field.bastion_right;
      const tag = attackable.has(side) ? ' (Possibile Bersaglio)' : '';
      body.push(el('div', { className: 'zone-label', style: 'padding:6px 4px' },
        [`Bastione ${name}${tag}`]));
      const row = el('div', { className: 'sheet-cards' });
      row.appendChild(Render.deckNode('wall', bastion.wall_count ?? 0));
      (bastion.warriors || []).forEach(w => {
        const mini = Render.warriorMini(w);
        mini.addEventListener('click', () => { haptic(); openEnemyCardSheet(w, p); });
        row.appendChild(mini);
      });
      body.push(row);
    });

    // Villaggio
    const buildings = ((p.field.village && p.field.village.buildings) || []).filter(b => !b.assigned_warrior);
    body.push(el('div', { className: 'zone-label', style: 'padding:6px 4px' }, ['Villaggio']));
    const villageRow = el('div', { className: 'sheet-cards' });
    buildings.forEach(b => {
      const row = Render.buildingMini(b);
      row.addEventListener('click', () => {
        haptic();
        openEnemyBuildingSheet(b.instance_id, playerId, () => openOpponentSheet(playerId));
      });
      villageRow.appendChild(Render.lyingSlot(row));
    });
    if (buildings.length > 0) body.push(villageRow);
    else body.push(el('div', { className: 'sheet-note' }, ['Nessuna Costruzione.']));

    Sheet.open({
      title: p.name,
      subtitle: `${p.lives} Vite` +
        (p.id === currentState.current_player_id ? ' · sta giocando' : ''),
      body,
      footer: [{ label: 'Chiudi', onClick: () => Sheet.close() }],
      refresh: () => openOpponentSheet(playerId),
    });
  }

  // Sheet di una Costruzione di un altro giocatore
  function openEnemyBuildingSheet(iid, playerId, onBack) {
    const p = currentState.players.find(pp => pp.id === playerId);
    const b = p && ((p.field.village && p.field.village.buildings) || []).find(x => x.instance_id === iid);
    if (!b) return;
    Sheet.open({
      body: cardSheetBody(getCardDef(iid), { completed: b.completed }, b.completed ? 'Costruzione Completa' : 'Costruzione Incompleta'),
      footer: [{ label: '‹ Indietro', onClick: onBack }],
      refresh: () => openEnemyBuildingSheet(iid, playerId, onBack),
    });
  }

  // Sheet di una Regione di un altro giocatore (toccata sul campo), in sola
  // lettura. Un suo Bastione che posso attaccare ora si attacca da qui.
  function openEnemyRegionSheet(playerId, region) {
    const p = currentState && currentState.players.find(pp => pp.id === playerId);
    if (!p) return;
    const reopen = () => openEnemyRegionSheet(playerId, region);
    const warriorNode = w => {
      const mini = Render.warriorMini(w);
      mini.addEventListener('click', () => { haptic(); openEnemyCardSheet(w, p, reopen); });
      return mini;
    };
    const body = [regionStatsHTML(region, p.field)];
    const footer = [];
    let title;

    if (region === 'vanguard') {
      const ws = p.field.vanguard || [];
      title = `Avanscoperta di ${p.name}`;
      body.push(ws.length ? el('div', { className: 'sheet-cards' }, ws.map(warriorNode))
        : regionEmpty('Nessun Guerriero in Avanscoperta: non può attaccare.'));

    } else if (region === 'village') {
      const bs = ((p.field.village && p.field.village.buildings) || []).filter(b => !b.assigned_warrior);
      title = `Villaggio di ${p.name}`;
      body.push(bs.length ? el('div', { className: 'sheet-cards' }, bs.map(b => {
        const mini = Render.buildingMini(b);
        mini.addEventListener('click', () => {
          haptic();
          openEnemyBuildingSheet(b.instance_id, playerId, reopen);
        });
        return Render.lyingSlot(mini);
      })) : regionEmpty('Nessuna Costruzione nel Villaggio.'));

    } else {
      const side = region === 'bastion_left' ? 'left' : 'right';
      const b = bastionOf(p, side);
      const ws = b.warriors || [];
      const walls = b.wall_count ?? 0;
      title = `Bastione ${side === 'left' ? 'Sinistro' : 'Destro'} di ${p.name}`;
      // Come i miei: la pila dei Muri solo se ce ne sono
      body.push(walls || ws.length
        ? el('div', { className: 'sheet-cards' }, [...(walls ? [Render.deckNode('wall', walls)] : []), ...ws.map(warriorNode)])
        : regionEmpty('Bastione vuoto.'));
      // In Battaglia, nel mio turno: si attacca toccandolo
      const t = canAttackNow() && myAttackTargets().find(tt => tt.player.id === playerId && tt.side === side);
      if (t) {
        footer.push({
          label: `Attacca · Danno stimato ${estimateDamage(p, side)}`,
          className: 'mbtn-gold',
          onClick: () => {
            Sheet.close(true);
            haptic(30);
            sendAction('battle', { defender_player_index: t.playerIndex, defender_bastion_side: side });
          },
        });
      }
    }

    Sheet.open({ title, body, footer, refresh: reopen });
  }

  // Danno della mia Avanscoperta contro il Bastione `side` di p, come in Battaglia
  function estimateDamage(p, side) {
    const vg = me().field.vanguard || [];
    const defs = bastionOf(p, side).warriors || [];
    const top = (ws, k) => (ws.length ? Math.max(...ws.map(w => w[k] || 0)) : 0);
    return Math.max(top(vg, 'att') - top(defs, 'dif'), 0) + Math.max(top(vg, 'git') - top(defs, 'git'), 0);
  }

  // onBack: dove torna «Indietro» (di norma la scheda del giocatore)
  function openEnemyCardSheet(w, owner, onBack = null) {
    const def = getCardDef(w.instance_id);
    const back = onBack || (() => openOpponentSheet(owner.id));
    const footer = [];
    if (w.evolved_from) {
      footer.push({
        label: 'Recluta',
        onClick: () => { Sheet.close(true); openRecruitSheet(w.evolved_from, w.name || w.instance_id, () => openEnemyCardSheet(w, owner, onBack)); },
      });
    }
    if (w.assigned_cards && w.assigned_cards.some(ac => ac.type !== 'wall')) {
      footer.push({
        label: 'Carte assegnate',
        onClick: () => { Sheet.close(true); openAssignedCardsSheet(w.instance_id, owner.id, 0, () => openEnemyCardSheet(w, owner, onBack)); },
      });
    }
    if (w.assigned_cards && w.assigned_cards.some(ac => ac.type === 'wall')) {
      const walls = w.assigned_cards.filter(ac => ac.type === 'wall');
      const revealable = walls.every(ac => ac.instance_id);
      footer.push({
        label: 'Muri assegnati',
        disabled: !revealable,
        onClick: revealable
          ? () => { Sheet.close(true); openAssignedWallSheet(w.instance_id, owner.id, 0, () => openEnemyCardSheet(w, owner, onBack)); }
          : () => {},
      });
    }
    footer.push({ label: '‹ Indietro', onClick: back });
    Sheet.open({
      body: cardSheetBody(def, { att: w.att, git: w.git, dif: w.dif }),
      footer,
      // Il Guerriero si ritrova per instance id nel campo attuale del proprietario
      refresh: () => {
        const p = currentState.players.find(pp => pp.id === owner.id);
        const f = p && p.field;
        const now = f && [...(f.vanguard || []), ...(f.bastion_left.warriors || []), ...(f.bastion_right.warriors || [])]
          .find(x => x.instance_id === w.instance_id);
        if (now) openEnemyCardSheet(now, p, onBack);
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Sheet: Recluta sotto un Eroe evoluto — l'Eroe ne conserva l'effetto Orda,
  // ma la sua carta non lo riporta.
  // ---------------------------------------------------------------------------

  function openRecruitSheet(recruitIid, heroName, onBack) {
    const def = getCardDef(recruitIid);
    Sheet.open({
      body: cardSheetBody(def, { instanceId: recruitIid }),
      footer: [
        { label: 'Eroe', onClick: () => { Sheet.close(true); if (onBack) onBack(); } },
      ],
      refresh: () => openRecruitSheet(recruitIid, heroName, onBack),
    });
  }

  // ---------------------------------------------------------------------------
  // Sheet: carte assegnate a un Guerriero (es. Trono)
  // ---------------------------------------------------------------------------

  // Posizione attuale di una carta assegnata tra quelle del suo Guerriero (-1: non c'è più)
  function assignedIndex(warriorIid, ownerPlayerId, iid, filter) {
    const owner = currentState.players.find(p => p.id === ownerPlayerId);
    const warrior = owner ? getAllWarriors(owner).find(w => w.instance_id === warriorIid) : null;
    return warrior ? (warrior.assigned_cards || []).filter(filter).findIndex(x => x.instance_id === iid) : -1;
  }

  function openAssignedCardsSheet(warriorIid, ownerPlayerId, idx, onBack) {
    const owner = currentState.players.find(p => p.id === ownerPlayerId);
    const warrior = owner ? getAllWarriors(owner).find(w => w.instance_id === warriorIid) : null;
    if (!warrior) return;
    const assignedCards = (warrior.assigned_cards || []).filter(ac => ac.type !== 'wall');
    if (assignedCards.length === 0) return;

    const ac = assignedCards[idx];
    const def = getCardDef(ac.instance_id);
    const isMine = ownerPlayerId === myPlayerId;
    const canComplete = ac.type === 'building' && ac.completed === false && isMine && isMyTurn();

    const footer = [];
    if (canComplete) {
      footer.push({
        label: 'Completa',
        className: 'mbtn-gold',
        onClick: () => { Sheet.close(true); sendAction('complete_building', { building_instance_id: ac.instance_id }); },
      });
    }
    // Si torna al Guerriero che porta la carta
    if (onBack) footer.push({ label: '‹ Guerriero', onClick: onBack });

    preloadCardImages([
      assignedCards[idx - 1] && assignedCards[idx - 1].instance_id,
      assignedCards[idx + 1] && assignedCards[idx + 1].instance_id,
    ]);
    showCardNavSheet({
      title: `${def ? def.name : ac.instance_id}`,
      subtitle: `Assegnata a ${warrior.name || warrior.base_card_id}` +
        (ac.completed !== undefined ? (ac.completed ? ' · ✓ Completata' : ' · Incompleta') : ''),
      def,
      ctx: { completed: ac.completed, instanceId: ac.instance_id, assigned: true },
      pos: { idx, total: assignedCards.length },
      onPrev: idx > 0 ? () => openAssignedCardsSheet(warriorIid, ownerPlayerId, idx - 1, onBack) : null,
      onNext: idx < assignedCards.length - 1 ? () => openAssignedCardsSheet(warriorIid, ownerPlayerId, idx + 1, onBack) : null,
      footer,
      refresh: () => {
        const now = assignedIndex(warriorIid, ownerPlayerId, ac.instance_id, x => x.type !== 'wall');
        if (now >= 0) openAssignedCardsSheet(warriorIid, ownerPlayerId, now, onBack);
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Sheet: Muri assegnati a un Guerriero (es. Arrampicarta) — a testa in giù
  // e numerati come nel Bastione; identità nascosta agli avversari dal server.
  // ---------------------------------------------------------------------------

  function openAssignedWallSheet(warriorIid, ownerPlayerId, idx, onBack) {
    const owner = currentState.players.find(p => p.id === ownerPlayerId);
    const warrior = owner ? getAllWarriors(owner).find(w => w.instance_id === warriorIid) : null;
    if (!warrior) return;
    const walls = (warrior.assigned_cards || []).filter(ac => ac.type === 'wall' && ac.instance_id);
    if (walls.length === 0) return;

    const ac = walls[idx];
    const def = getCardDef(ac.instance_id);

    const footer = [];
    // Si torna al Guerriero che porta la carta
    if (onBack) footer.push({ label: '‹ Guerriero', onClick: onBack });

    preloadCardImages([
      walls[idx - 1] && walls[idx - 1].instance_id,
      walls[idx + 1] && walls[idx + 1].instance_id,
    ]);
    showCardNavSheet({
      title: def ? def.name : ac.instance_id,
      subtitle: `Muro assegnato a ${warrior.name || warrior.base_card_id}`,
      def,
      ctx: { instanceId: ac.instance_id },
      pos: { idx, total: walls.length },
      onPrev: idx > 0 ? () => openAssignedWallSheet(warriorIid, ownerPlayerId, idx - 1, onBack) : null,
      onNext: idx < walls.length - 1 ? () => openAssignedWallSheet(warriorIid, ownerPlayerId, idx + 1, onBack) : null,
      footer,
      refresh: () => {
        const now = assignedIndex(warriorIid, ownerPlayerId, ac.instance_id, x => x.type === 'wall' && x.instance_id);
        if (now >= 0) openAssignedWallSheet(warriorIid, ownerPlayerId, now, onBack);
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Sheet: vite, effetti attivi, log
  // ---------------------------------------------------------------------------

  function openLivesSheet(idx = 0) {
    const my = me();
    if (!my || !my.life_cards || my.life_cards.length === 0) {
      Toast.show('Nessuna Vita rimasta', 'error');
      return;
    }
    const cards = my.life_cards;
    const iid = cards[idx];
    const def = getCardDef(iid);
    preloadCardImages([cards[idx - 1], cards[idx + 1]]);
    showCardNavSheet({
      title: `Vita ${idx + 1} di ${cards.length}`,
      subtitle: 'Solo tu puoi vedere le tue carte-Vita.',
      def,
      ctx: { instanceId: iid },
      pos: { idx, total: cards.length },
      onPrev: idx > 0 ? () => openLivesSheet(idx - 1) : null,
      onNext: idx < cards.length - 1 ? () => openLivesSheet(idx + 1) : null,
      refresh: () => {
        const now = me().life_cards || [];
        if (now.length > 0) openLivesSheet(now.includes(iid) ? now.indexOf(iid) : Math.min(idx, now.length - 1));
      },
    });
  }

  function openActiveFxSheet() {
    const my = me();
    if (!my) return;
    const items = Render.activeEffectItems(my);
    if (items.length === 0 && !Sheet.isOpen()) return;
    const body = items.length === 0 ? [el('div', { className: 'sheet-note' }, ['Nessun effetto attivo.'])] : items.map(item => el('div', { className: 'opt-row gold', style: 'pointer-events:none' }, [
      el('span', { className: 'opt-icon' }, ['✧']),
      el('span', { className: 'opt-main' }, [
        el('span', { className: 'opt-label' }, [item.label]),
        el('span', { className: 'opt-sub', style: 'display:block' }, [item.desc]),
      ]),
    ]));
    Sheet.open({
      title: '✧ Effetti',
      body,
      footer: [{ label: 'Chiudi', onClick: () => Sheet.close() }],
      refresh: openActiveFxSheet,
    });
  }

  function openLogSheet() {
    const state = currentState;
    const list = Chronicle.entries(state);
    const opts = { cardDefs, myPlayerId };
    // Dal più recente in cima: turni e, dentro ogni turno, mosse in ordine inverso
    const html = Chronicle.groupByTurn(list).reverse().map(g => {
      const head = g.header ? `<div class="log-turn">${Chronicle.toHTML(g.header.text, state, opts)}</div>` : '';
      const rows = g.items.slice().reverse().map(e =>
        `<div class="log-row log-${e.kind}">${Chronicle.toHTML(e.text, state, opts)}</div>`).join('');
      return `<div class="log-group">${head}${rows}</div>`;
    }).join('');
    Sheet.open({
      title: 'Cronaca della partita',
      subtitle: list.length && list[0].id > 1 ? 'Le mosse più vecchie non sono più mostrate' : '',
      body: html || '<div class="log-empty">Ancora nessuna mossa.</div>',
      footer: [{ label: 'Chiudi', onClick: () => Sheet.close() }],
      refresh: openLogSheet,
    });
  }

  // ---------------------------------------------------------------------------
  // Orda
  // ---------------------------------------------------------------------------

  function openHordeSheet() {
    const my = me();
    if (!my || !isMyTurn()) return;
    const hordes = my.available_hordes || [];
    if (hordes.length === 0) { Toast.show('Nessuna Orda disponibile', 'error'); return; }

    // Un gruppo per Orda (Regione + Specie). Le carte già attive per il proprio
    // gruppo non vanno riproposte; le altre carte dello stesso gruppo permettono
    // di cambiare l'effetto Orda attivo.
    const zoneOf = (key) => PICKER_ZONES.find(z => z.key === key) || { label: key };
    pickGrouped({
      title: 'Attiva un effetto Orda',
      subtitle: "Un'Orda resta attiva finché non si divide o scegli un altro effetto",
      groups: [{
        zones: hordes.map(h => ({
          icon: zoneOf(h.zone).icon,
          label: `${zoneOf(h.zone).label} — ${capitalize(h.species)}`,
          rows: h.warriors.filter(w => !w.active).map(w => ({
            name: w.name,
            note: w.horde_effect,
            value: { w, zone: h.zone },
          })),
        })),
      }],
      empty: 'Nessuna Orda disponibile',
      onPick: ({ w, zone }) => sendAction('horde', {
        horde_card_id: w.base_card_id, warrior_instance_id: w.instance_id, zone,
      }),
    });
  }

  // ---------------------------------------------------------------------------
  // Battaglia
  // ---------------------------------------------------------------------------

  function openBattleSheet() {
    if (!isMyTurn()) return;
    if (currentState.battles_remaining <= 0) { Toast.show('Hai già attaccato questo turno', 'error'); return; }
    const my = me();
    if (!my.field.vanguard || my.field.vanguard.length === 0) {
      Toast.show('Non hai Guerrieri in Avanscoperta', 'error');
      return;
    }

    const targets = myAttackTargets();
    if (targets.length === 0) { Toast.show('Nessun bersaglio disponibile', 'error'); return; }

    const attAtt = Math.max(0, ...my.field.vanguard.map(w => w.att));
    const attGit = Math.max(0, ...my.field.vanguard.map(w => w.git));

    // Indice del giocatore nello stato, richiesto dall'azione battle
    const indexOf = new Map(targets.map(t => [`${t.player.id}:${t.side}`, t.playerIndex]));
    const players = playersFromMe().filter(p => targets.some(t => t.player.id === p.id));
    pickBastion({
      title: 'Battaglia — scegli il Bastione da attaccare',
      subtitle: `I tuoi attaccanti: ATT ${attAtt} · GIT ${attGit}`,
      players,
      filter: (p, side) => indexOf.has(`${p.id}:${side}`),
      note: (p, side) => `Danno stimato: ${estimateDamage(p, side)}`,
      onPick: (p, side) => {
        haptic(30);
        sendAction('battle', { defender_player_index: indexOf.get(`${p.id}:${side}`), defender_bastion_side: side });
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Interazioni pendenti (sheet bloccati)
  // ---------------------------------------------------------------------------

  function showSearchSheet(deckView, pendingSearch) {
    const titles = {
      cercapersone_base: 'Cercapersone — scegli una Recluta',
      cercapersone_prodigio: 'Cercapersone — scegli una Recluta',
      giulio_horde: 'Orda di Giulio — cerca Giulio II',
    };
    const subs = {
      cercapersone_base: 'La Recluta scelta va nella tua mano.',
      cercapersone_prodigio: 'Prodigio: la Recluta scelta va nella tua mano e diventa Eterea.',
      giulio_horde: 'Giulio II va nella tua mano.',
    };
    // Le copie della stessa carta sono raggruppate in una riga "×N": l'ordine del
    // mazzo non viene mostrato.
    const matches = deckView.filter(c => c.matches).map(c => c.instance_id);
    const others = deckView.filter(c => !c.matches).map(c => c.instance_id);
    const title = titles[pendingSearch.context] || 'Cerca nel mazzo';
    const shown = pickCard({
      title,
      subtitle: `${subs[pendingSearch.context] || ''} ${matches.length} carte selezionabili su ${deckView.length} nel mazzo.`.trim(),
      groups: [
        { head: 'Selezionabili', cards: matches },
        { head: 'Resto del mazzo', cards: others, disabled: true },
      ],
      dedupe: true,
      locked: true,
      cancelLabel: 'Esci senza prendere',
      onCancel: () => sendAction('resolve_search', {}),
      onPick: (iid) => sendAction('resolve_search', { chosen_iid: iid }),
    });
    // Nessuna carta adatta nel mazzo: si può solo uscire
    if (!shown) {
      Sheet.open({
        title,
        body: [el('div', { className: 'sheet-note' }, ["Nel mazzo non c'è nessuna carta adatta."])],
        footer: [{
          label: 'Continua',
          className: 'mbtn-gold',
          onClick: () => { Sheet.close(true); sendAction('resolve_search', {}); },
        }],
        locked: true,
      });
    }
  }

  function showBibliotecaSheet(interaction) {
    const my = me();
    const hand = (my && my.hand) || [];
    const isWall = interaction.type === 'biblioteca_wall';

    if (hand.length === 0) { sendAction('resolve_biblioteca', {}); return; }

    if (isWall) {
      pickCard({
        title: 'Biblioteca — scegli una carta',
        subtitle: 'La carta scelta diventa un Muro in un tuo Bastione',
        cards: hand,
        locked: true,
        cancelLabel: null,
        onPick: (chosenIid) => pickBastion({
          title: 'Biblioteca — in quale Bastione?',
          players: [my],
          locked: true,
          cancelLabel: null,
          onPick: (p, side) => sendAction('resolve_biblioteca', { wall_card_iid: chosenIid, wall_bastion_side: side }),
        }),
      });
    } else {
      pickCard({
        title: 'Biblioteca — scegli una carta da scartare',
        cards: hand,
        locked: true,
        cancelLabel: null,
        onPick: (chosenIid) => sendAction('resolve_biblioteca', { discard_iid: chosenIid }),
      });
    }
  }

  function showVelocementoSheet(buildingIids) {
    pickCard({
      title: 'Velocemento — scegli una Costruzione',
      subtitle: 'La Costruzione scelta diventa Eterea',
      cards: buildingIids,
      note: (def) => def ? def.base_effect : null,
      locked: true,
      cancelLabel: null,
      onPick: (iid) => sendAction('resolve_velocemento', { building_instance_id: iid }),
    });
  }

  function showAgilpescaSheet() {
    const my = me();
    const hand = (my && my.hand) || [];
    pickCard({
      title: 'Agilpesca — scegli una carta da scartare',
      cards: hand,
      locked: true,
      cancelLabel: null,
      onPick: (iid) => sendAction('resolve_agilpesca', { discard_iid: iid }),
    });
  }

  // Orda di Evelyn: la Magia appena giocata va rigiocata, con nuovi bersagli.
  // Riusa la UI di targeting della prima giocata (vedi recastPending).
  function showEvelynRecastSheet(pending) {
    const baseId = pending.base_card_id;
    const def = cardDefs[baseId];
    Sheet.open({
      title: 'Orda di Evelyn',
      subtitle: `${def ? def.name : baseId} viene giocata una seconda volta: scegli i nuovi bersagli.`,
      body: def ? Render.cardViewNode(def, {}) : [],
      footer: [
        {
          label: 'Rinuncia',
          onClick: () => {
            Sheet.close(true);
            recastPending = null;
            sendAction('recast_spell', { base_card_id: baseId, skip: true });
          },
        },
        {
          label: 'Rigioca',
          className: 'mbtn-gold',
          onClick: () => {
            Sheet.close(true);
            recastPending = baseId;
            showSpellOptions(baseId, def);
            // Se il targeting non è possibile il flusso si chiude con un toast
            // senza aprire nulla: riproponi la scelta, altrimenti l'interazione
            // resterebbe in sospeso senza UI.
            setTimeout(() => {
              if (recastPending && !Sheet.isOpen()) {
                recastPending = null;
                showEvelynRecastSheet(pending);
              }
            }, 50);
          },
        },
      ],
      locked: true,
    });
  }

  function showMagiscudoSheet(pending) {
    const caster = playerName(pending.caster_id);
    const spellDef = getCardDef(pending.spell_iid);
    const spellName = spellDef ? spellDef.name : 'una Magia';
    Sheet.open({
      title: 'Magiscudo — reagisci!',
      subtitle: `${caster} ha lanciato ${spellName} contro di te.`,
      body: spellDef ? Render.cardViewNode(spellDef, {}) : [],
      footer: [
        {
          label: 'Lascia passare',
          onClick: () => { Sheet.close(true); sendAction('resolve_magiscudo_counter', { accept: false }); },
        },
        {
          label: 'Usa Magiscudo',
          className: 'mbtn-gold',
          onClick: () => { Sheet.close(true); sendAction('resolve_magiscudo_counter', { accept: true }); },
        },
      ],
      locked: true,
    });
  }

  function showMalcomuneSheet(pending) {
    const shown = pickWarrior({
      title: 'Malcomune — scegli il Guerriero da scartare',
      subtitle: `${playerName(pending.caster_id)} ti costringe a scartare un Guerriero ${capitalize(pending.species)}`,
      players: [me()],
      filter: (w) => { const d = getCardDef(w.instance_id); return !!d && d.species === pending.species; },
      locked: true,
      cancelLabel: null,
      onPick: (w) => sendAction('resolve_malcomune', { warrior_iid: w.instance_id }),
    });
    if (!shown) sendAction('resolve_malcomune', {});
  }

  function showCardoSheet() {
    const shown = pickWarrior({
      title: 'Cardo — sposta un Guerriero',
      subtitle: 'Facoltativo: puoi anche saltare',
      players: [me()],
      locked: true,
      cancelLabel: 'Salta',
      onCancel: () => sendAction('resolve_cardo_move', {}),
      onPick: (w, p, zoneKey) => {
        pickRegion({
          title: `Cardo — dove sposti ${w.name}?`,
          exclude: zoneKey,
          locked: true,
          cancelLabel: null,
          onPick: (dest) => sendAction('resolve_cardo_move', { warrior_iid: w.instance_id, destination: dest }),
        });
      },
    });
    if (!shown) sendAction('resolve_cardo_move', {});
  }

  // ---------------------------------------------------------------------------
  // Fine partita
  // ---------------------------------------------------------------------------

  function showGameOver(state) {
    stopLocalTimer();
    Sheet.close(true);
    clearSession();
    Screens.show('over');
    spawnConfetti();
    const winner = state.players.find(p => p.id === state.winner_id);
    const iWon = state.winner_id === myPlayerId;
    $('over-title').textContent = iWon ? 'Vittoria!' : 'Fine partita';
    $('over-winner').textContent = iWon ? 'Hai conquistato il Barbacane'
      : winner ? `${winner.name} conquista il Barbacane` : 'Nessun vincitore';

    // Riepilogo: solo la classifica; toccandola si aprono le statistiche
    // complete in tabella (come sul desktop). Dati da chronicle.js.
    const esc = Chronicle.escapeHTML;
    $('over-scores').innerHTML = Chronicle.standings(state).map(r => {
      const seat = state.players.indexOf(r.player);
      const me = r.player.id === myPlayerId;
      const win = r.player.id === state.winner_id;
      return `<div class="over-row${win ? ' winner' : ''}">`
        + `<span class="over-place">${r.place}</span>`
        + `<span class="over-who"><span class="over-name"><span class="chr-player chr-seat-${seat}">${esc(r.player.name)}</span>`
        + `${me ? ' <span class="over-you">(tu)</span>' : ''}</span>`
        + `<span class="over-outcome">${esc(r.outcome)}</span></span></div>`;
    }).join('') + '<span class="over-more">Statistiche della partita ›</span>';
    updateRematchUI(state);
    haptic(iWon ? 120 : 40);
  }

  // Statistiche di fine partita in tabella: una colonna per giocatore (in
  // ordine di classifica), una riga per statistica, per starci in verticale.
  function openStatsSheet() {
    const state = currentState;
    if (!state) return;
    const esc = Chronicle.escapeHTML;
    const rows = Chronicle.standings(state);
    const cls = r => (r.player.id === state.winner_id ? ' class="winner"' : '');
    const head = rows.map(r => {
      const seat = state.players.indexOf(r.player);
      return `<th${cls(r)}><span class="ost-place">${r.place}°</span>`
        + `<span class="chr-player chr-seat-${seat}">${esc(r.player.name)}</span>`
        + `${r.player.id === myPlayerId ? '<span class="over-you">(tu)</span>' : ''}</th>`;
    }).join('');
    const outcomes = '<tr class="ost-outcome"><th scope="row">Esito</th>'
      + rows.map(r => `<td${cls(r)}>${esc(r.outcome)}</td>`).join('') + '</tr>';
    const stats = Chronicle.STAT_COLUMNS.map(c => `<tr><th scope="row">${c.label}</th>`
      + rows.map(r => `<td${cls(r)}>${r.stats[c.key] || 0}</td>`).join('') + '</tr>').join('');
    Sheet.open({
      title: 'Statistiche della partita',
      body: `<div class="ost-wrap"><table class="over-table"><thead><tr><th></th>${head}</tr></thead>`
        + `<tbody>${outcomes}${stats}</tbody></table></div>`,
      footer: [{ label: 'Chiudi', onClick: () => Sheet.close() }],
    });
  }

  function updateRematchUI(state) {
    const btn = $('btn-rematch');
    const note = $('over-rematch-note');
    btn.hidden = !['practice', 'lobby', 'campaign'].includes(state.mode);
    btn.disabled = false;
    const invited = rematchOffer && rematchOffer.player_id !== myPlayerId;
    btn.textContent = invited ? 'Unisciti alla rivincita' : state.mode === 'campaign' ? 'Rigioca la tappa' : 'Rivincita';
    // Tappa superata: il pulsante d'oro è «Torna alla mappa»
    btn.classList.toggle('cta-gold', !(state.campaign && state.campaign.reward && state.campaign.reward.won));
    Campaign.showResult(state, $('gameover-campaign'));
    note.hidden = !invited && state.mode !== 'lobby';
    note.textContent = invited
      ? `${playerName(rematchOffer.player_id)} propone la rivincita.`
      : 'La rivincita apre una nuova sala d\'attesa con gli stessi posti: gli altri riceveranno l\'invito.';
  }

  async function onRematchClick() {
    const btn = $('btn-rematch');
    btn.disabled = true;
    try {
      const res = await api('/game/rematch', { game_id: gameId, session_token: sessionToken });
      // Si lascia la partita finita: da qui in poi conta solo la nuova
      WS.disconnect();
      Sheet.close(true);
      $('confetti').innerHTML = '';
      rematchOffer = null;
      sessionToken = res.session_token;
      myPlayerId = res.player_id;
      isTutorial = false;
      if (res.mode === 'practice') {
        gameId = res.game_id;
        lobbyCode = null;
        isCreator = false;
        enterGame(res.state);
      } else {
        gameId = null;
        currentState = null;
        lobbyCode = res.lobby_code;
        isCreator = !!res.is_creator;
        showWaitingRoom(res.lobby);
      }
    } catch (e) {
      btn.disabled = false;
      Toast.show(e.message, 'error');
    }
  }

  // ---------------------------------------------------------------------------
  // Transizioni delle carte (motion.js)
  // ---------------------------------------------------------------------------

  // Sul telefono il campo mostra le Regioni come triangoli con i soli numeri:
  // una carta che lascia la mano vola verso la Regione in cui è finita.
  const MOTION_TILES = {
    vanguard: 'fld-vanguard',
    bastion_left: 'tw-left', wall_left: 'tw-left',
    bastion_right: 'tw-right', wall_right: 'tw-right',
    village: 'tw-village', life: 'st-lives',
  };

  function _motionOptions(state) {
    return {
      // Carte pescate: arrivano dal mazzo (contatore in alto)
      sourceFor: (iid, el) => (el.closest('#hand') ? $('tb-deck') : null),
      // Carte giocate: verso la mia Regione;
      // Magie e scarti si dissolvono
      targetFor: (iid) => {
        const where = Motion.locate(state, myPlayerId, iid);
        const id = MOTION_TILES[where];
        return id ? $(id) : null;
      },
      // Costruzione giocata incompleta: si corica volando verso il Villaggio
      lieFor: (iid) => {
        const p = state.players.find(x => x.id === myPlayerId);
        const b = p && ((p.field.village || {}).buildings || []).find(x => x.instance_id === iid);
        return b && !b.completed && !b.assigned_warrior ? 90 : 0;
      },
      // Le Regioni sono sagome SVG: si illuminano invece dell'impulso dei riquadri
      onLand: (el) => (el instanceof SVGElement ? Board.flash(el) : Motion.pulse(el)),
    };
  }

  // ---------------------------------------------------------------------------
  // Trasporto
  // ---------------------------------------------------------------------------

  async function sendAction(action, params = {}) {
    DragPlay.sent();
    // Nel tutorial l'attacco può passare prima dallo schema della Battaglia
    if (action === 'battle' && _previewTutorialBattle(params)) return;
    if (recastPending && action === 'play_spell') {
      const { instance_id, ...rest } = params;
      action = 'recast_spell';
      params = { base_card_id: recastPending, ...rest };
      recastPending = null;
    }
    if (WS && gameId) {
      WS.sendAction(action, params);
      return;
    }
    try {
      const res = await api('/game/action', {
        game_id: gameId, session_token: sessionToken, action, params,
      });
      onStateUpdate(res.state, action, res.result);
    } catch (e) {
      DragPlay.reject();
      Toast.show(e.message || 'Errore', 'error');
    }
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Errore server');
    return data;
  }

  async function apiFetch(path) {
    const res = await fetch(path);
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Errore server');
    return data;
  }

  // ---------------------------------------------------------------------------
  // API pubblica (usata da render.js e dagli event listener)
  // ---------------------------------------------------------------------------

  return {
    init,
    getCardDef,
    cardName,
    onHandTap,
    openFieldWarriorSheet,
    openBuildingSheet,
    openOpponentSheet,
    sendAction,
    canAttackNow,
    attackTargetKeys: targetKeys,
    isTutorial: () => isTutorial,
  };
})();

document.addEventListener('DOMContentLoaded', () => Mob.init());
