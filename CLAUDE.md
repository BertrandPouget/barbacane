# Barbacane — Note per Claude

Contesto di lavoro per Claude. Il `README.md` è per gli umani (regole, come provare, come aggiungere carte) e non va duplicato qui.

## Come mantenere questo file

Scopo: evitare che un Claude futuro **sbagli** o perda molto tempo. Non è documentazione del gioco né diario delle modifiche.

- **Prova**: una riga entra solo se, senza di essa, un Claude che legge il codice sbaglierebbe (rompe un invariante, modifica un posto solo dove ne servono tre, viola una convenzione dell'utente). Se il codice lo dice da solo in un minuto, non va qui.
- **Sì**: convenzioni dell'utente, logica duplicata in più file, "va aggiunto in N posti", trappole controintuitive, dove sta cosa (a livello di file, non di funzione minore).
- **No**: come funziona una funzionalità, dettagli di UI/CSS (misure, colori, zoom, valori tarati), elenchi che il codice già contiene (azioni, flag, campi), numeri di righe, date, cronaca di cosa è stato fatto.
- **Forma**: una voce = 1–2 righe, rimandando al file/funzione per il resto. Lunghezza massima del file ~130 righe: per aggiungere, prima comprimi o togli.
- **Quando**: alla fine di un lavoro che cambia la struttura (nuovo modulo, modalità, interazione pendente, stack/deploy) o che ha fatto scoprire una trappola. Ritocchi, fix e funzionalità di UI di norma non lo toccano. Correggi sempre ciò che non è più vero.

---

## Stato e convenzioni

- Gioco **completo e in produzione** (tutte le carte di `assets/data/cards.json` implementate). Deploy automatico da GitHub su Render free tier + Postgres Neon: https://barbacane-online.onrender.com (servizio configurato dalla dashboard Render, niente Blueprint). Lavoro corrente: rifinitura. Interfaccia di partita: campo a triangoli sul mobile; il desktop tiene le Regioni rettangolari ma ne riprende colori, pittura e simboli.
- **Voci della home** (identiche su desktop e mobile, da usare nei testi per gli utenti): **Gioca** (Crea/Unisciti lobby, Bot compresi), **Campagna**, **Tutorial**, **Catalogo**.
- **Lingua**: commenti e messaggi al giocatore in italiano; rispondere all'utente in italiano.
- **Python**: conda, ambiente `barbacane`. Avvio: `python main.py` → `http://localhost:8000` (desktop), `/m` (mobile; `?desktop=1` forza il desktop).
- **Due client separati** con lo stesso protocollo: desktop `frontend/desktop/` (`app.js`, `renderer.js`, `style.css`) e mobile `frontend/mobile/` (`app.js`, `render.js`, `mobile.css`, con una sua copia della palette). **Ogni modifica di UI va fatta su entrambi.**
- **Estetica**: la UI riusa il linguaggio delle carte (Caudex, palette, nastri/esagoni di `card_factory/assets/card.html`): cornici a facce e grana (`--grain`: sul desktop filtro SVG; sul mobile immagine `assets/images/ui/grain*.png`, anche nel campo di `board.js`, perché Safari iOS disegna i filtri SVG a bassa risoluzione: niente `feTurbulence` nel mobile). Niente emoji nella UI. Solo CSS/JS vanilla, niente librerie.
- **Pannelli dei menu**: classe `.menu-frame`: il bordo trasparente (`--frame-size`) tiene la misura; cornice e punte sono una sagoma sola in `::before` (clip-path + veli e fili in `--frame-facets` via border-image): disegnarle in due pezzi lascia giunture. Il pannello non può usare il suo `::before`. Colori con `--frame-color`/`--frame-fill` (default in `:where()`, interno pieno). Sta in fondo a entrambi i CSS: una regola con `#id` sul pannello la scavalca. Non chiamarla `.bastion` (è `.region.bastion` in partita).
- **Barre in alto** (menu e partita, nei due client): accorciate ai lati (`--bar-in`), con due punte sotto gli angoli: barra e punte sono una sagoma sola in `::before` (clip-path) col filo in `::after`, quindi quei due pseudo-elementi sono occupati; lo stesso per i fogli dal basso del mobile (`.sheet`, punte in alto). Niente cornice di pagina.
- **Nessuna test suite**: `python -m engine.game` simula una partita; per il resto script nello scratchpad con `create_game`/`create_practice_game`. UI: server + nome giocatore `Test`.
- Regole autoritative: `assets/rules/rules.md`. Testo delle carte: `assets/data/cards.json` (unica fonte per motore, frontend e card_factory).

## Mappa del codice

```
main.py            FastAPI: router, static, SPA, /m, /health, cache busting (?v=<hash>), cleanup loop
engine/
  models.py        Pydantic: carte, istanze, Player, GameState (mana_for_turn)
  cards.py, deck.py  Registry carte; mazzo, pescata, instance id
  deckbuilding.py, campaign.py  Mazzi personali e campagna (dati in assets/data/decks.json, campaign.json)
  actions.py       Azioni di turno + pre-validazioni per carta (ActionError)
  effects.py       EFFECT_REGISTRY: Magie, Costruzioni, Orde
  battle.py        Adiacenza, statistiche con bonus, danni, resolve_battle
  game.py          create_game/create_practice_game, _begin_turn, end_turn, public_state, simulate_game
                   (con un suo bot casuale, che non è il Bot delle partite)
  pending.py       resolve_*: chiusura di pending_search / pending_interactions / Velocemento
  tutorial.py      Tutorial: partita scriptata di 4 turni a obiettivi
  chronicle.py     Cronaca (log/eventi → frasi) e statistiche di fine partita
  bot/             IA dei Bot in partita: play.py (turno, ricerca, livelli), eval.py (modello appreso,
                   Schieramento), weights*.json (i pesi)
server/
  routes.py        REST + WebSocket, _dispatch_action, timer, turni Bot (campaign_routes.py: REST di campagna e profili)
  lobby.py         Lobby in memoria, Bot in lobby, rivincita multigiocatore
  ws_manager.py    Connessioni, broadcast, timer turno
  storage.py       Postgres (DATABASE_URL) o SQLite
frontend/          Servito su /; nella radice solo manifest, robots, sitemap
  desktop/         Client desktop (index.html, app.js, renderer.js, style.css)
  mobile/          Client mobile (modulo Mob), ui.js (sheet, toast), board.js (campo a triangoli)
  shared/          Moduli comuni ai due client: ws, spotlight, sparks, audio, chronicle, session, dice,
                   cardart (minicarte), motion (transizioni), drag (giocare le carte trascinandole),
                   turndial (segnaturno di inizio turno), campaign (.js e .css: campagna, editor dei mazzi),
                   campaignmap e campaignpack (disegni SVG della mappa e dei pacchetti)
assets/            Servito su /assets: data/ (cards.json, test_cards.json), images/, sounds/, rules/
card_factory/      Grafica carte (vedi suo README) → output/full, output/preview, output/mini, serviti su /card_images
bot_factory/       Addestramento e misura dei Bot (vedi suo README): produce i pesi di engine/bot/weights*.json (decks.py: misura mazzi e tappe)
```

## Flusso di un'azione

Client → WebSocket `{type: "action", action, params}` → `routes._dispatch_action`, che: gestisce `leave_game`; valida il copione nei tutorial; azzera l'eterea (`_ETHEREAL_BREAKING`); **blocca tutto se c'è un `pending_search` o una `pending_interactions[0]`** (ammette solo il `resolve_*` corrispondente); controlla la fase (`_PHASE_REQUIRED`); chiama l'handler (elenco in `handlers`); Fucina; fine turno automatica dopo l'ultima battaglia (non nei tutorial); risolve i pending dei Bot; `chronicle.sync`. Poi salva, manda a ognuno il proprio `public_state` e schedula il turno Bot. Errori di regola = `ActionError` → `{type: "error"}` solo a chi ha agito.

- Fasi: `action` → `schieramento` → `battaglia` (azione `next_phase`); `end` a partita finita.
- **Interazioni pendenti**: un effetto che chiede una scelta imposta `pending_search` o accoda `{type, player_id, ...}` in `pending_interactions` (alcune le risolve il bersaglio fuori turno). Possono coesistere: il `pending_search` ha la precedenza, anche nei client (prima la ricerca, poi l'interazione). **Un nuovo tipo va aggiunto in tre posti**: mappa in `_dispatch_action` (+ `resolve_*` in `engine/pending.py`), `_settle_interaction` in `engine/bot/play.py` (altrimenti le partite con Bot si bloccano), UI di entrambi i client. `end_turn` può fermarsi su `cardo_move` e riprendere dopo `resolve_cardo_move`.
- Orde attive finché il gruppo regge; gli Eroi ereditano l'Orda della Recluta (`<recluta>_horde`).

## Modalità di partita

- **Multigiocatore**: le lobby vivono **solo in memoria** (un riavvio perde le sale d'attesa, non le partite avviate). Ordine della lobby = ordine di `state.players` = adiacenza. I Bot non hanno riga in `players`. Un turno si salta da solo solo col timer di lobby (`turn_timer > 0`), mai per disconnessione.
- **Giocatore Singolo** (schermata `bot-difficulty`, non più raggiungibile dalla home): game_id `vs-…`, umano primo, timer disattivato. Come campagna e tutorial ha una sola riga in `players` (`player_1`).
- **Bot**: girano in background **solo se almeno un umano è connesso**; il turno è calcolato tutto, salvato, poi raccontato al tavolo mossa per mossa (`bot_step`). Un turno da 3–4 s è accettabile: non sacrificare la forza per la velocità. Se una Magia del Bot aspetta la risposta di un umano (Magiscudo, Malcomune) `run_bot_turn` ritorna a turno aperto e riprende alla chiamata successiva: tutto ciò che fa dev'essere ripetibile.
- **Forza dei Bot**: non è scritta a mano, sta nei pesi: `engine/bot/weights.json` per il mazzo comune, `weights_personal.json` per i mazzi personali (li sceglie `Profile.model_for`; ognuno è un modello lineare e una piccola rete, addestrati in self-play con `python -m bot_factory.train`; numpy/scipy solo in locale: il server valuta in Python puro, `requirements.txt` non cambia). Dopo aver cambiato carte, regole o le caratteristiche di `engine/bot/eval.py` vanno riaddestrati entrambi i file e rimisurati i tre livelli (`PROFILES`) con `arena`: ricetta e trappole dell'addestramento in `bot_factory/README.md`. I livelli differiscono per ampiezza di ricerca e rumore sul giudizio, mai per un errore fisso.
- **Mazzi personali** (`state.personal_decks`: campagna e lobby con «Mazzi personali»): ogni giocatore ha `deck` e `discard_pile` suoi. Nel motore usare sempre `state.deck_of/discards_of/discard/undiscard`, mai `state.deck`/`state.discard_pile`: una carta va negli scarti del **proprietario**, ricavato dal numero dell'instance id (`OWNER_SPAN` in `models.py`).
- **Regole dei mazzi** in `decks.json` → `rules`; i controlli sono in `deckbuilding.py` e ricopiati in `DeckRules` (`campaign.js`). Compensazione per chi non comincia: `start_walls`, `late_mana`; `dry_walls` (Muri che si sgretolano a mazzo e scarti vuoti) evita che le partite a 3–4 si blocchino. Cambiando carte, regole, mazzi o tappe: `python -m bot_factory.decks check`, poi `arena` e `campaign`.
- **Campagna**: game_id `cp-…`, `mode="campaign"`, umano sempre `player_1`; se cade, la tappa finisce anche con più avversari vivi (`_check_winner`). Ricompensa data una volta sola da `_save_state` in `routes.py`: ogni salvataggio dopo una mossa passa da lì, non da `save_game`. Profilo anonimo nella tabella `profiles`: il suo codice vale da password, quindi mai nell'URL, nei log o in `public_state`.
- **Tappe** (`campaign.json`): l'`id` è la chiave dei progressi salvati, non va mai cambiato. Strada principale nell'ordine del file, deviazioni con `side` + `after`; quale tappa ne apre un'altra lo dicono `opens_after` (`engine/campaign.py`) e la sua copia `before` in `campaign.js`. `at` è il posto sulla mappa nei due formati (unità di `campaignmap.js`): spostata una tappa, guardare la mappa intera su desktop e telefono.
- **Cronaca**: le informazioni coperte (pescate, Muri, scarti dalla mano) vanno in `private_text`, mai nel testo pubblico. Una carta nuova che produce eventi/log merita una frase in `_tell_log`/`_tell_event`.
- **Tutorial**: copione a obiettivi con numeri tarati sulle carte vere (Mana, ATT/DIF, Muri): cambiare una carta usata può rompere i conti, ricontrollarli giocandolo. Il turno del Manichino è il `setup` dello step dopo «Fine Turno». `CARD_READS` (lettura delle carte al primo tocco) usa rettangoli in % sull'immagine della carta: se cambia il layout di `card.html` vanno ritarati. Selettori mobile in `_MOBILE_HIGHLIGHT_MAP`.
- **Modalità Test**: nome `Test`/`Test2` → carte di `assets/data/test_cards.json` in cima al mazzo, 10 Mana e 5 Azioni a turno.
- Rivincita e ripresa partita: `POST /game/rematch` (`state.mode` distingue i casi), `frontend/shared/session.js`.

## Modello dati

- **Instance id** = `{base_card_id}_{n}` (`get_base_card_id()` lo inverte); mano, Vite, Muri, mazzo e scarti contengono instance id.
- Testo con `&` iniziale (`*_is_additive`) si somma al Base. `mini_name` in `cards.json` è solo per le minicarte del client.
- **Parametri di gioco nel codice**, non in un config: Mana in `mana_for_turn` (ricopiato in `MANA` di `frontend/shared/turndial.js`), 2 Azioni (anche `maxActions` nei due `app.js`) e pesca a 6 in `game.py`, 3 Vite in `create_game`.
- `public_state` nasconde agli avversari mano, Vite, Muri, risorse e gran parte di `active_effects` (whitelist): un nuovo effetto visibile va aggiunto lì.

## Effetti delle carte

- `@register_effect("<effect_id>")` in `effects.py`. Firme: Magie `(state, player, prodigy=False, **targeting)`, Costruzioni `(state, player, completed=False, **kw)`, Orde `(state, player, warrior_iid=None, **kw)`.
- **Passive** (Ariete, Catapulta, Fossato, Fucina…): l'effetto ritorna `{"passive": True}`, la logica vera è in `battle.py`/`actions.py`/`game.py`.
- **Pre-validazione**: le condizioni per giocare una Magia/Costruzione vanno in `actions.py` (`play_spell`/`play_building`/`complete_building`) **prima** che la carta lasci la mano: un errore dall'effetto arriva quando la carta è già consumata. Le condizioni indipendenti dai bersagli vanno anche in `hand_play_error` (→ `play_errors`), con cui i client fermano la giocata prima dei selettori; per i completamenti in `building_complete_error` (→ `complete_errors`).
- Non esistono scarto libero né recupero di Muri. Eroe scartato → torna la Recluta con le assegnate; Recluta scartata → anche le assegnate negli scarti. Dado (D6): tira con `_roll_die()` e registra con `_die_event()` (dà il `roll_id` che serve a `frontend/shared/dice.js` per mostrare il dado; testo dell'esito in `OUTCOMES` lì).

**Checklist per una carta nuova o cambiata:**
1. `assets/data/cards.json`.
2. Effetto in `effects.py` (+ pre-validazione in `actions.py`, + passiva/trigger in `game.py`/`battle.py`).
3. Targeting in **entrambi** i client, sempre con i **selettori comuni** (desktop `Renderer.show*Picker`, mobile `pick*`), mai liste fatte a mano.
4. Bot (`engine/bot/play.py`): bersagli di una Magia in `_spell_options` (senza, il Bot non la gioca), nuovo modo di giocare una carta in `_candidates`, nuovo pending in `_settle_interaction`; poi riaddestrare i pesi.
5. Tutorial: la carta compare negli script?
6. Grafica: `card_factory/images/<id>.png` → `python card_factory/2_generate_cards.py <id>` (genera full, preview, mini; tutto committato). `images/` non è versionata: se manca il PNG, lo script usa l'illustrazione di ripiego (Patrizio), che è giusta per le carte che non ne hanno una loro (es. Estrattore) ma ne cancella una vera. Una modifica al testo va rigenerata su tutte le carte toccate.
7. Regola cambiata → `assets/rules/rules.md`.

## Persistenza e deploy

- Ogni azione ricarica lo stato dal DB e lo risalva: lo stato in memoria non è mai la fonte di verità di una partita avviata.
- **Prima `save_game`, poi `save_player`** (FK su Postgres). Placeholder `?` convertiti da `_q()`.
- `cleanup_games` elimina le partite ferme da 7 giorni (finite o no), solo se c'è stato traffico sul DB dall'ultima volta. Lo storico per lo sviluppatore (niente UI) è `match_history`, una riga per partita escluso il tutorial: la scrive `save_game` al passaggio a `finished`, o la pulizia per le partite mai concluse.
- **Mai interrogare il DB a intervalli fissi**: il server non dorme mai e Neon, che si sospende dopo 5 min senza query, resterebbe acceso 24 ore su 24 (consuma le ore di compute gratuite).
- Render è tenuto sveglio da un cron-job esterno (+ ping `/health` del client ogni 4 min). Un nuovo file JS/CSS va referenziato negli `index.html` con un percorso del sito (`/shared/x.js`), non con un URL `http…`, altrimenti sfugge al cache busting. Le immagini delle carte nel JS vanno costruite con `CardArt.imageUrl` (in HTML e CSS il `?v=` lo aggiunge `main.py`): un indirizzo scritto a mano funziona ma perde la cache.
- **SEO** (`<head>` duplicato nei due `index.html`): l'interfaccia sta in contenitori `data-nosnippet` (lo snippet dev'essere la meta description), l'`h1` è il logo della home (fuori da `data-nosnippet`) con alt = `<title>`, niente `<link rel="apple-touch-icon">` (Google lo userebbe come favicon; l'icona iOS è in `_ROOT_ICONS` di `main.py`).

## Trappole note

- **Adiacenza**: il Bastione destro confina col sinistro del primo giocatore **vivo** a destra. Logica duplicata in `battle.py`, `frontend/desktop/renderer.js`, `frontend/mobile/render.js`, `frontend/mobile/app.js`: cambiarla ovunque.
- **Regola del Prodigio**: `_prodigy_active` in `actions.py`, ricopiata nei client per il targeting (`_computeSpellProdigy` desktop, `computeSpellProdigy` mobile). La stella delle minicarte usa invece `prodigy_ready` dal server.
- **Bonus Orda alle Caratteristiche** (Patrizio, Orfeo, Polemarco): sta in due posti, `temp_modifiers` del Guerriero e un effetto `horde_stat_bonus`. Si dà solo con `_grant_horde_stats` e si toglie solo con `Player.drop_stat_bonus`: rimuovere l'effetto da solo lascia il bonus per sempre, e alla riattivazione si somma.
- **Giocate senza Azioni** (eterea, Orde di Madeleine/Faust/Joseph, Cardo+Decumano): regola in `actions.py`, ricopiata in `_is_free` di `engine/bot/play.py` e nei client (`_isFreePlay`/`_isFreeComplete` desktop, `isFreePlay`/`isFreeComplete` mobile), che con 0 Azioni lasciano attive solo quelle.
- **Muri a riprese**: i client mandano un `add_wall` per carta (girata col doppio clic/tocco); i successivi, fino a 3, sono gratis finché `len(state.log)` non cambia (`open_wall_slots` in `actions.py`). Un'azione nuova che non scrive nel log lascerebbe aperta l'Azione dei Muri.
- **Transizioni** (`motion.js`): i client ridisegnano tutto a ogni `state_update`; si anima solo ciò che ha `data-instance-id`. Gli avversari sul desktop sono riassunti senza carte: le loro animazioni sono in `_animateOpponents`. Le Costruzioni incomplete sono coricate (classe `lying`, ruotata dal CSS tranne nei fantasmi: la rotazione in volo e la gemma dritta le fa `motion.js`); in una fila vanno avvolte con `lyingSlot` (renderer/render), che tiene il posto orizzontale.
- **Trascinamento** (`drag.js`): le zone valide per carta sono in `DragPlay.zonesFor`; la giocata al rilascio è in `_playDropped`/`playDropped` dei due client. Una carta con un nuovo modo di essere giocata va gestita anche lì.
- **Minicarte** (`cardart.js`, classi `.mc-*` in entrambi i CSS): sopra una carta `.has-art` il CSS nasconde tutto tranne minicarta e badge del costo; ciò che deve restare visibile va marcato `card-keep`. Il corpo del nome è tarato sul nome più lungo: se arriva un nome più lungo, usa `mini_name`. Le carte assegnate a un Guerriero si disegnano sotto di lui in `CardArt.attachAssigned` (un nuovo tipo assegnabile va gestito lì). La cornice (progetto 280×400) ha le misure in tre posti da tenere allineati: `FRAME_SVG` in `cardart.js`, le % delle `.mc-*` nei due CSS, `FRAME_MINI` di `card.html` (dorso piccolo).
- **Tavolo desktop**: la dimensione delle carte la calcola `fitCards()` (`renderer.js`); con altezza ≤ 1000px alcune zone hanno `zoom`, quindi si misurano con `getBoundingClientRect`.
- **Finestre di sola consultazione**: passare `refresh` a `Sheet.open` (mobile) o `reopen` a `showRegionSheet` (desktop), altrimenti si chiudono mentre l'avversario gioca.
- **Campo mobile** (`board.js`): Regioni come sagome SVG in unità di tavola (geometria fissa in `SHAPES`, disegno costruito una volta sola). Gli id delle sagome (`fld-vanguard`, `tw-*`, `opp-b*`) li usano il tutorial (`_MOBILE_HIGHLIGHT_MAP`), le transizioni (`MOTION_TILES`) e il trascinamento (`Board.contains`): rinominarli ovunque. Il campo può mostrare un altro giocatore (occhio, `viewId` in `app.js`): mano e azioni restano sempre mie.
- **Regioni dipinte sul desktop**: palette copiata da `PALETTE` di `board.js` in `--rg-*` di `style.css`, simboli `.ov-*` copiati da `mobile.css`. La pittura (lati frastagliati) è un figlio `.rg-paint` rimesso da `paintRegions()` dopo `render()`: chi ridisegna una Regione fuori da `render()` deve richiamarla; bordi ed evidenziazioni si danno con `--rg-line`, non con `border`/`background`.
- **Bot e regole delle route**: i Bot chiamano il motore senza passare da `_dispatch_action`, quindi ciò che fanno solo le route (decadenza dell'Eterea, Fucina dopo l'ultima Azione) è ricopiato in `_apply_spec`/`run_bot_turn`. `engine/bot/eval.py` calcola Danni, Orde e Fossato in aritmetica, senza il motore: una regola di Battaglia o un effetto Orda cambiati vanno cambiati anche lì.
