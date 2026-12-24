"""
Motore di gioco principale di Barbacane.

Gestisce:
- Inizializzazione partita
- Flusso del turno (mana, azioni, riposizionamento, Orda, Battaglia, Pesca)
- Trigger di effetti a inizio/fine turno
- Condizione di vittoria
- Bot casuale per test
"""

from __future__ import annotations
import random
import uuid
from typing import Any, Dict, List, Optional

from engine.models import (
    GameState,
    Player,
    PlayerField,
    Bastion,
    Village,
    WarriorInstance,
    BuildingInstance,
)
from engine.cards import CARD_REGISTRY, get_card, WarriorCard, SpellCard, BuildingCard
from engine.deck import build_deck, build_personal_deck, draw_cards, get_base_card_id, make_wall_instance
from engine.deckbuilding import RULES
from engine.effects import apply_effect
from engine.battle import (
    resolve_battle, get_valid_attack_targets, battle_building_bonus, fossato_block_message, release_player_cards,
)
from engine.actions import (
    ActionError,
    play_warrior,
    play_building,
    play_spell,
    complete_building,
    add_wall,
    open_wall_slots,
    reposition_warrior,
    activate_horde,
    evolve_warrior,
    spell_prodigy_ready,
    hand_play_error,
    building_complete_error,
    decimo_take_error,
    giulio_search_error,
)
from engine.effects import _apply_scrigno_bonus, _die_event, _roll_die
from engine import chronicle


# ---------------------------------------------------------------------------
# Inizializzazione partita
# ---------------------------------------------------------------------------

def create_game(player_names: List[str], game_id: Optional[str] = None,
                player_ids: Optional[List[str]] = None,
                decks: Optional[List[Dict[str, Any]]] = None,
                first_player: Optional[int] = None) -> GameState:
    """
    Crea e inizializza una nuova partita.
    - Mescola il mazzo
    - Distribuisce 5 carte a ogni giocatore
    - Sceglie casualmente il primo giocatore
    `player_ids` (opzionale) fissa gli id dei giocatori prima della distribuzione,
    così il log delle pescate iniziali usa gli id definitivi (es. quelli della lobby).
    `decks` (opzionale): un mazzo personale per giocatore, nell'ordine dei posti:
    {"name", "cards": {base_card_id: copie}} (regole in engine/deckbuilding.py).
    `first_player` (opzionale): posto di chi comincia, invece che a caso.
    """
    if not 2 <= len(player_names) <= 4:
        raise ValueError("Barbacane richiede da 2 a 4 giocatori.")
    if player_ids is None:
        player_ids = [f"player_{i+1}" for i in range(len(player_names))]
    if len(player_ids) != len(player_names):
        raise ValueError("player_ids e player_names devono avere la stessa lunghezza.")
    if decks is not None and len(decks) != len(player_names):
        raise ValueError("Serve un mazzo per ogni giocatore.")

    if game_id is None:
        game_id = str(uuid.uuid4())[:8]

    players = [
        Player(
            id=player_ids[i],
            name=name,
            mana=0,
            mana_remaining=0,
            actions_remaining=2,
        )
        for i, name in enumerate(player_names)
    ]

    deck: List[str] = []
    if decks is None:
        deck = build_deck()
    else:
        for seat, player in enumerate(players):
            player.deck = build_personal_deck(seat, decks[seat]["cards"])
    if first_player is None:
        first_player = random.randint(0, len(players) - 1)

    state = GameState(
        game_id=game_id,
        turn=1,
        current_player_index=first_player,
        first_player_index=first_player,
        phase="action",
        players=players,
        deck=deck,
        battles_remaining=1,
        personal_decks=decks is not None,
        deck_lists={p.id: d for p, d in zip(players, decks or [])},
    )

    # Distribuisce 3 carte-vita a ogni giocatore (pescate dal mazzo)
    for player in players:
        for _ in range(3):
            if state.deck_of(player.id):
                player.life_cards.append(state.deck_of(player.id).pop(0))

    # Distribuisce 6 carte in mano a ogni giocatore
    # Se un giocatore si chiama "Test", le prime carte pescate sono quelle di test_cards.json
    _test_cards = _load_test_card_ids()
    for player in players:
        if player.name in ("Test", "Test2") and _test_cards:
            _move_to_front(state.deck_of(player.id), _test_cards)
        draw_cards(state, player.id, 6)

    # Con i mazzi personali le partite sono più rapide e chi comincia avrebbe un
    # vantaggio netto: ognuno parte con dei Muri presi dal proprio mazzo, di più
    # chi non comincia, che nei primi turni riceve anche un Mana in più
    # (_late_start_mana; misure con bot_factory/decks.py).
    if decks is not None:
        walls = RULES["start_walls"]
        for i, player in enumerate(players):
            for bastion in (player.field.bastion_left, player.field.bastion_right):
                for _ in range(walls["first" if i == first_player else "others"]):
                    if player.deck:
                        bastion.walls.append(make_wall_instance(player.deck.pop(0)))

    # Assegna il Mana iniziale al primo giocatore
    _begin_turn(state)

    # La cronaca parte da qui: la distribuzione iniziale non va raccontata
    chronicle.start(state)

    return state


def create_practice_game(player_name: str, difficulty: str = "normal", game_id: Optional[str] = None,
                         num_bots: int = 1, bot_names: Optional[List[str]] = None) -> GameState:
    """
    Crea una partita di pratica in solitaria contro 1–3 Bot (regole e mazzo
    reali, non scriptati), tutti della stessa difficoltà. Il giocatore umano
    parte sempre per primo, per un'esperienza più diretta subito dopo i tutorial.
    `bot_names` (opzionale) riusa i nomi dei Bot, es. per la rivincita contro
    gli stessi avversari.
    """
    if difficulty not in ("easy", "normal", "hard"):
        difficulty = "normal"
    num_bots = max(1, min(3, num_bots))
    if game_id is None:
        game_id = f"vs-{uuid.uuid4().hex[:8]}"

    # Nomi dei Bot: Reclute casuali col prefisso "Mecha-" (es. Mecha-Araminta),
    # come nelle lobby multiplayer.
    recruits = [f"Mecha-{c.name}" for c in CARD_REGISTRY.values()
                if c.type == "warrior" and getattr(c, "subtype", None) == "recruit"
                and f"Mecha-{c.name}".casefold() != (player_name or "").strip().casefold()]
    if bot_names and len(bot_names) == num_bots:
        bot_names = list(bot_names)
    elif len(recruits) >= num_bots:
        bot_names = random.sample(recruits, num_bots)
    else:
        bot_names = [f"Bot {i + 1}" for i in range(num_bots)]
    state = create_game([player_name or "Tu", *bot_names], game_id=game_id)

    if state.current_player_index != 0:
        # create_game ha scelto a caso un Bot come primo giocatore: annulla il
        # suo inizio turno e rifallo per il giocatore umano.
        bot = state.current_player
        bot.mana_remaining = 0
        bot.actions_remaining = 2
        state.current_player_index = 0
        _begin_turn(state)
    state.first_player_index = 0
    state.turn_timer = 0
    state.bot_player_ids = [p.id for p in state.players[1:]]
    state.bot_difficulty = difficulty
    state.mode = "practice"
    # Il primo turno è stato rifatto per il giocatore umano: la cronaca riparte da lui
    chronicle.start(state)
    return state


# ---------------------------------------------------------------------------
# Inizio/Fine turno
# ---------------------------------------------------------------------------

def _late_start_mana(state: GameState) -> int:
    """Mazzi personali: Mana in più, nei primi turni, a chi non ha cominciato."""
    rule = RULES["late_mana"]
    if (state.personal_decks and state.current_player_index != state.first_player_index
            and rule["from_turn"] <= state.turn <= rule["to_turn"]):
        return rule["bonus"]
    return 0


def _crumble_walls(state: GameState, player: Player) -> None:
    """
    Mazzi personali: chi non ha più carte da pescare scarta i primi Muri di ogni
    Bastione, che dal turno dopo tornano a girare. Senza, in tre o quattro le carte
    finiscono tutte sul tavolo e la partita si blocca.
    """
    if not state.personal_decks or state.deck_of(player.id) or state.discards_of(player.id):
        return
    lost = 0
    for bastion in (player.field.bastion_left, player.field.bastion_right):
        crumbled = bastion.walls[:RULES["dry_walls"]]
        del bastion.walls[:RULES["dry_walls"]]
        for wall in crumbled:
            state.discard(wall.instance_id)
        lost += len(crumbled)
    if lost:
        state.add_log(player.id, "walls_crumble", count=lost)


def _begin_turn(state: GameState) -> None:
    """
    Inizia il turno del giocatore corrente:
    1. Assegna Mana
    2. Attiva effetti di Costruzioni a inizio turno
    3. Reset azioni
    """
    player = state.current_player

    # Reset stato turno
    player.actions_remaining = 2
    player.ethereal_card = None
    player.ethereal_complete = None
    player.pending_velocemento_buildings = []
    player.pending_velocemento_prodigy = False
    state.phase = "action"
    state.battle_done_this_turn = False
    state.battles_remaining = 1 + player.extra_battles
    player.extra_battles = 0

    # Nota: le Orde attivate NON si disattivano a inizio turno. Un'Orda resta attiva
    # finché non si divide (riposizionamento/scarto, vedi deactivate_broken_horde) o
    # finché il giocatore non sceglie un altro effetto Orda per lo stesso gruppo
    # (deactivate_horde_for_switch). Fa eccezione l'Orda del Trono, sempre riattivata
    # qui sotto in _trigger_building_start.

    # Pulisce modificatori temporanei da effetti "end_of_turn" precedenti
    _clear_turn_expired_effects(player)

    # Assegna Mana
    mana = state.mana_for_turn(state.turn)
    if player.skip_mana_next_turn:
        mana = 0
        player.skip_mana_next_turn = False
        state.add_log(player.id, "skip_mana")
    else:
        mana += _late_start_mana(state)
    player.mana_remaining = mana
    state.add_log(player.id, "receive_mana", amount=mana)

    # Modalità test: mana e azioni illimitate per il giocatore "Test"
    if player.name in ("Test", "Test2"):
        player.mana_remaining = 10
        player.actions_remaining = 5

    # Effetti Costruzioni a inizio turno (estrattore, biblioteca, fucina completata)
    _trigger_building_start(state, player)

    # Rimuovi effetti "next_own_turn" ora che le costruzioni hanno verificato i vincoli
    _clear_next_own_turn_effects(player)

    # Effetti differiti dal turno precedente (investimento prodigio, divinazione)
    _process_deferred_effects(state, player)


def _trigger_building_start(state: GameState, player: Player) -> None:
    """Attiva gli effetti di Costruzione che si attivano a inizio turno."""
    trono_done: set = set()  # più Troni sullo stesso Guerriero: l'effetto si applica una volta
    for b_inst in player.field.village.buildings:
        base_id = b_inst.base_card_id
        card = get_card(base_id)
        if not isinstance(card, BuildingCard):
            continue
        if base_id in ("estrattore", "biblioteca", "sorgiva"):
            if base_id == "biblioteca":
                result = apply_effect(card.effect_id, state, player, completed=b_inst.completed, trigger="start")
                if result.get("needs_discard") or result.get("needs_wall_choice"):
                    state.pending_interactions.append({
                        "type": "biblioteca_wall" if b_inst.completed else "biblioteca_discard",
                        "player_id": player.id,
                    })
            else:
                apply_effect(card.effect_id, state, player, completed=b_inst.completed, trigger="start")
        elif base_id == "fucina" and b_inst.completed:
            # Fucina completata: 3a Azione garantita ogni turno
            player.actions_remaining += 1
        elif base_id == "trono" and b_inst.completed and b_inst.assigned_warrior \
                and b_inst.assigned_warrior not in trono_done:
            trono_done.add(b_inst.assigned_warrior)
            # Trono completo: l'effetto Orda del Guerriero assegnato è sempre
            # attivo, si ri-attiva automaticamente a ogni inizio turno (indipendente
            # dalla persistenza normale delle Orde: qui si pulisce e riapplica sempre,
            # per evitare che i bonus si accumulino turno dopo turno).
            target_w = next(
                (w for w in player.all_warriors() if w.instance_id == b_inst.assigned_warrior),
                None,
            )
            if target_w:
                w_card = get_card(target_w.base_card_id)
                if isinstance(w_card, WarriorCard) and w_card.horde_effect_id:
                    _clear_trono_horde_effects(player, target_w.instance_id)
                    target_w.horde_active = True
                    before = {id(e) for e in player.active_effects}
                    apply_effect(w_card.horde_effect_id, state, player, warrior_iid=target_w.instance_id)
                    for eff in player.active_effects:
                        if id(eff) not in before:
                            eff["trono_warrior"] = target_w.instance_id


def _trigger_building_end(state: GameState, player: Player) -> int:
    """Attiva gli effetti di Costruzione a fine turno. Ritorna il bonus al limite di mano da Granai."""
    complete_granai = [b for b in player.field.village.buildings
                       if b.base_card_id == "granaio" and b.completed]
    base_granai = [b for b in player.field.village.buildings
                   if b.base_card_id == "granaio" and not b.completed]

    bonus = len(complete_granai)
    for _ in base_granai:
        roll = _roll_die()
        triggered = roll >= 4
        if triggered:
            bonus += 1
        _die_event(state, "granaio", player.id, roll, triggered=triggered)
    return bonus


def _clear_trono_horde_effects(player: Player, warrior_iid: str) -> None:
    """Rimuove gli effetti Orda generati dal Trono per questo Guerriero nel turno
    precedente, prima di riapplicarli: l'effetto Orda del Trono si ri-attiva ogni
    inizio turno, quindi va pulito e riapplicato per evitare che i bonus si accumulino."""
    player.clear_trono_horde_effects(warrior_iid)


def _process_deferred_effects(state: GameState, player: Player) -> None:
    """Processa effetti con expires='start_of_next_own_turn' (Investimento prodigio, Divinazione)."""
    to_remove = []
    for eff in player.active_effects:
        if eff.get("expires") != "start_of_next_own_turn":
            continue
        etype = eff.get("type")
        mana = 0
        if etype == "investimento_deferred":
            mana = eff.get("mana", 2)
        elif etype == "divinazione_base":
            mana = 1
        elif etype == "divinazione_all_mage":
            mana = len(player.mages_in_field())
        if mana > 0:
            player.mana_remaining += mana
            # Il Mana arriva ora: la cronaca lo racconta in questo turno
            state.recent_events.append({
                "type": "mana", "card": etype.split("_")[0],
                "player_id": player.id, "mana_gained": mana,
                "scrigno_bonus": _apply_scrigno_bonus(player, mana),
            })
        elif etype == "equipotenza_own":
            warrior_iid = eff.get("warrior_iid")
            for w in player.all_warriors():
                if w.instance_id == warrior_iid:
                    w.temp_modifiers["att"] = w.temp_modifiers.get("att", 0) - eff.get("att_delta", 0)
                    w.temp_modifiers["dif"] = w.temp_modifiers.get("dif", 0) - eff.get("dif_delta", 0)
                    break
        elif etype == "equipotenza_enemy":
            warrior_iid = eff.get("warrior_iid")
            target_player = state.get_player(eff.get("target_player_id"))
            if target_player:
                for w in target_player.all_warriors():
                    if w.instance_id == warrior_iid:
                        w.temp_modifiers["att"] = w.temp_modifiers.get("att", 0) - eff.get("att_delta", 0)
                        w.temp_modifiers["dif"] = w.temp_modifiers.get("dif", 0) - eff.get("dif_delta", 0)
                        break
        to_remove.append(eff)
    for eff in to_remove:
        player.active_effects.remove(eff)


def check_fucina_after_action(state: GameState, player: Player) -> Optional[dict]:
    """
    Controlla se le Fucine base devono concedere Azioni aggiuntive (dopo aver esaurito le azioni).
    Ogni Fucina base in campo fa un roll indipendente. Chiamata dopo ogni azione che consuma un'azione.
    """
    if player.actions_remaining != 0:
        return None
    if any(e.get("type") == "fucina_base_triggered" for e in player.active_effects):
        return None
    base_fucine = [b for b in player.field.village.buildings
                   if b.base_card_id == "fucina" and not b.completed]
    if not base_fucine:
        return None
    player.active_effects.append({"type": "fucina_base_triggered", "expires": "end_of_turn"})
    rolls = []
    for _ in base_fucine:
        roll = _roll_die()
        extra = roll >= 4
        if extra:
            player.actions_remaining += 1
        _die_event(state, "fucina", player.id, roll, extra_action=extra)
        rolls.append({"roll": roll, "extra_action": extra})
    return {"fucina_rolls": rolls}


def _clear_next_own_turn_effects(player: Player) -> None:
    """Rimuove effetti con expires='next_own_turn' all'inizio del turno del giocatore."""
    to_remove = [e for e in player.active_effects if e.get("expires") == "next_own_turn"]
    for eff in to_remove:
        player.active_effects.remove(eff)


def _clear_turn_expired_effects(player: Player) -> None:
    """Rimuove effetti temporanei scaduti a fine turno."""
    to_remove = []
    for eff in player.active_effects:
        if eff.get("type") == "eracle_destroy_building":
            eff.pop("pending_defender", None)  # scelta dell'Orda di Eracle non usata
        if eff.get("expires") == "end_of_turn":
            # Rimuovi modificatori
            if eff.get("type") == "plasmarmo":
                for w in player.all_warriors():
                    if w.instance_id == eff.get("target"):
                        w.temp_modifiers["att"] = max(0, w.temp_modifiers.get("att", 0) - eff.get("att", 0))
                        w.temp_modifiers["dif"] = max(0, w.temp_modifiers.get("dif", 0) - eff.get("dif", 0))
                        w.temp_modifiers["git"] = max(0, w.temp_modifiers.get("git", 0) - eff.get("git", 0))
            elif eff.get("type") == "spell_discount":
                school = eff.get("school")
                if school in player.spell_cost_reductions:
                    player.spell_cost_reductions[school] = max(
                        0, player.spell_cost_reductions[school] - eff.get("discount", 1)
                    )
            to_remove.append(eff)
    for eff in to_remove:
        player.active_effects.remove(eff)

    # Reset battle ATT bonus "next_battle"
    for eff in player.active_effects:
        if eff.get("expires") == "next_battle":
            pass  # verranno rimossi dopo la battaglia


def end_turn(state: GameState) -> GameState:
    """
    Termina il turno del giocatore corrente e passa al successivo.
    Se Cardo completato + Decumano in villaggio, aggiunge una pending_interaction
    cardo_move e ritorna early (il turno riprende dopo resolve_cardo_move).
    """
    player = state.current_player

    # Cardo completato + Decumano → offri spostamento guerriero prima di pescare
    has_cardo_complete = any(
        b.base_card_id == "cardo" and b.completed
        for b in player.field.village.buildings
    )
    has_decumano = any(
        b.base_card_id == "decumano"
        for b in player.field.village.buildings
    )
    cardo_move_pending = any(i.get("type") == "cardo_move" for i in state.pending_interactions)
    cardo_move_done = any(e.get("type") == "cardo_move_done" for e in player.active_effects)
    if has_cardo_complete and has_decumano and not cardo_move_pending and not cardo_move_done:
        state.pending_interactions.append({"type": "cardo_move", "player_id": player.id})
        return state

    # Fase finale: effetti costruzioni a fine turno
    granaio_bonus = _trigger_building_end(state, player)

    # Pesca fino al limite (6 + bonus Granai)
    from engine.deck import draw_to_hand_limit
    draw_to_hand_limit(state, player.id, limit=6 + granaio_bonus)
    if len(player.hand) < 6 + granaio_bonus:
        _crumble_walls(state, player)

    # Pulisci effetti scaduti a fine turno e interazioni pendenti
    _clear_turn_expired_effects(player)
    state.pending_interactions.clear()

    # Registra che il giocatore ha completato un turno
    player.turns_completed += 1

    # Verifica condizione di vittoria prima di passare
    winner = _check_winner(state)
    if winner:
        state.phase = "end"
        state.winner_id = winner.id
        state.add_log(winner.id, "game_over", winner=winner.name)
        return state

    # Passa al prossimo giocatore vivo
    num = len(state.players)
    next_idx = (state.current_player_index + 1) % num
    while not state.players[next_idx].is_alive:
        next_idx = (next_idx + 1) % num

    # Trova il primo giocatore vivo che apre ogni round (first_player_index potrebbe essere eliminato)
    round_opener = state.first_player_index
    while not state.players[round_opener].is_alive:
        round_opener = (round_opener + 1) % num
    if next_idx == round_opener:
        state.turn += 1

    state.current_player_index = next_idx
    state.add_log(state.players[next_idx].id, "start_turn", turn=state.turn)

    # Inizia il prossimo turno
    _begin_turn(state)

    return state


def abandon_game(state: GameState, player_id: str) -> dict:
    """
    Il giocatore abbandona la partita: tutte le sue carte (mano, vite, campo)
    vanno negli scarti e viene eliminato. Se resta un solo giocatore vivo,
    questi vince a tavolino. Se era il turno di chi abbandona, il turno passa
    al prossimo giocatore vivo.
    """
    player = state.get_player(player_id)
    if player is None:
        raise ActionError("Giocatore non trovato.")
    if state.winner_id or state.phase == "end":
        raise ActionError("La partita è già finita.")
    if not player.is_alive:
        raise ActionError("Sei già stato eliminato.")

    was_current = state.current_player.id == player_id

    # Tutte le carte del giocatore tornano negli scarti, come per chi perde
    # l'ultima Vita in Battaglia
    release_player_cards(state, player)

    state.recent_events.append({"type": "abandon", "player_id": player_id})
    state.add_log(player_id, "abandon")

    result: dict = {"abandoned": player_id}

    winner = _check_winner(state)
    if winner:
        state.phase = "end"
        state.winner_id = winner.id
        state.add_log(winner.id, "game_over", winner=winner.name)
        result["winner_id"] = winner.id
        return result

    # Se era il suo turno, passa al prossimo giocatore vivo (stessa logica di end_turn)
    if was_current:
        num = len(state.players)
        next_idx = (state.current_player_index + 1) % num
        while not state.players[next_idx].is_alive:
            next_idx = (next_idx + 1) % num
        round_opener = state.first_player_index
        while not state.players[round_opener].is_alive:
            round_opener = (round_opener + 1) % num
        if next_idx == round_opener:
            state.turn += 1
        state.current_player_index = next_idx
        state.add_log(state.players[next_idx].id, "start_turn", turn=state.turn)
        _begin_turn(state)
        result["turn_ended"] = True

    return result


# ---------------------------------------------------------------------------
# Condizione di vittoria
# ---------------------------------------------------------------------------

def _check_winner(state: GameState) -> Optional[Player]:
    alive = state.alive_players()
    if len(alive) == 1:
        return alive[0]
    # Campagna: caduto il giocatore la tappa è persa, anche se restano più
    # avversari (vince chi ha tolto l'ultima Vita, o il primo rimasto)
    if state.campaign and alive and not state.players[0].is_alive:
        return state.current_player if state.current_player.is_alive else alive[0]
    if len(alive) == 0:
        return state.players[0]  # fallback improbabile
    return None


# ---------------------------------------------------------------------------
# Fase di Battaglia
# ---------------------------------------------------------------------------

def do_battle(
    state: GameState,
    attacker_player_id: str,
    defender_player_index: int,
    defender_bastion_side: str,
) -> dict:
    """
    Esegue la fase di Battaglia.
    """
    player = state.current_player
    if player.id != attacker_player_id:
        raise ActionError("Non è il tuo turno.")

    if state.battles_remaining <= 0:
        raise ActionError("Hai già effettuato tutte le Battaglie disponibili questo turno.")

    # Verifica adiacenza
    valid_targets = get_valid_attack_targets(state)
    target_key = (defender_player_index, defender_bastion_side)
    if target_key not in valid_targets:
        # Bersaglio escluso dal Fossato: spiega perché (e quanta GIT serve)
        if 0 <= defender_player_index < len(state.players):
            motivo = fossato_block_message(state, defender_player_index, defender_bastion_side)
            if motivo:
                raise ActionError(motivo)
        raise ActionError(f"Bersaglio non valido: giocatore {defender_player_index} bastione {defender_bastion_side}.")

    # Applica bonus ATT da effetti "next_battle"
    _apply_battle_bonuses(player)

    result = resolve_battle(
        state,
        attacker_player_index=state.current_player_index,
        defender_player_index=defender_player_index,
        defender_bastion_side=defender_bastion_side,
    )

    state.battles_remaining -= 1
    state.battle_done_this_turn = True

    # Pulisci effetti "next_battle"
    _clear_battle_effects(player)

    # Controlla vittoria
    if _check_winner(state):
        state.phase = "end"
        winner = _check_winner(state)
        state.winner_id = winner.id if winner else None

    return result


def _apply_battle_bonuses(player: Player) -> None:
    for eff in player.active_effects:
        if eff.get("expires") == "next_battle":
            target_iid = eff.get("target")
            att_bonus = eff.get("att", 0)
            for w in player.all_warriors():
                if w.instance_id == target_iid:
                    w.temp_modifiers["att"] = w.temp_modifiers.get("att", 0) + att_bonus


def _clear_battle_effects(player: Player) -> None:
    to_remove = [e for e in player.active_effects if e.get("expires") == "next_battle"]
    for e in to_remove:
        # Rimuovi i modificatori aggiunti
        target_iid = e.get("target")
        att_bonus = e.get("att", 0)
        for w in player.all_warriors():
            if w.instance_id == target_iid:
                w.temp_modifiers["att"] = max(0, w.temp_modifiers.get("att", 0) - att_bonus)
        player.active_effects.remove(e)


# ---------------------------------------------------------------------------
# Stato pubblico (per broadcast ai client)
# ---------------------------------------------------------------------------

def _tutorial_view(state: GameState) -> Optional[dict]:
    # Import locale: engine.tutorial importa a sua volta moduli del motore.
    from engine.tutorial import public_view
    return public_view(state)


def public_state(state: GameState, viewer_player_id: Optional[str] = None) -> dict:
    """
    Ritorna una vista dello stato di gioco sicura per il broadcast.
    Le informazioni private (mano, identità dei Muri avversari) vengono oscurate.
    """
    players_view = []
    for p in state.players:
        # In fase di Battaglia i Guerrieri mostrano già il bonus delle Costruzioni
        # (Ariete, Catapulta, Saracinesca), come nel calcolo del Danno.
        bb = battle_building_bonus(p) if state.phase == "battaglia" else None
        p_view = {
            "id": p.id,
            "name": p.name,
            "lives": p.lives,
            "life_cards": p.life_cards if p.id == viewer_player_id else None,
            "mana_remaining": p.mana_remaining if p.id == viewer_player_id else None,
            "actions_remaining": p.actions_remaining if p.id == viewer_player_id else None,
            "wall_slots": open_wall_slots(state, p) if p.id == viewer_player_id else None,
            "hordes_activated_this_turn": p.hordes_activated_this_turn if p.id == viewer_player_id else None,
            "available_hordes": _available_hordes(p) if p.id == viewer_player_id else None,
            # Effetti Orda a pulsante: accendono il pulsante nel dettaglio del Guerriero
            "decimo_take_ready": (
                decimo_take_error(state, p) is None
                if p.id == viewer_player_id else None
            ),
            "giulio_search_ready": (
                giulio_search_error(state, p) is None
                if p.id == viewer_player_id else None
            ),
            "active_effects": p.active_effects if p.id == viewer_player_id else [
                e for e in p.active_effects
                if e.get("type") in {
                    "spell_immune", "guerremoto", "investimento_deferred",
                    "divinazione_base", "divinazione_all_mage", "equipotenza_own",
                }
            ],
            "spell_immune": any(e.get("type") == "spell_immune" for e in p.active_effects),
            "ethereal_card": p.ethereal_card if p.id == viewer_player_id else None,
            "ethereal_complete": p.ethereal_complete if p.id == viewer_player_id else None,
            "pending_velocemento_buildings": p.pending_velocemento_buildings if p.id == viewer_player_id else [],
            # Mazzi personali: quante carte restano a ognuno, e il nome del mazzo
            "deck_count": len(p.deck) if state.personal_decks else None,
            "discard_count": len(p.discard_pile) if state.personal_decks else None,
            "deck_name": state.deck_lists.get(p.id, {}).get("name"),
            "hand_count": len(p.hand),
            "hand": p.hand if p.id == viewer_player_id else None,
            # Magie in mano che ora attiverebbero il Prodigio (stella piena sulla minicarta)
            "prodigy_ready": (
                [iid for iid in p.hand if spell_prodigy_ready(p, iid)]
                if p.id == viewer_player_id else None
            ),
            # Carte in mano che ora non si possono giocare, col motivo: i client
            # fermano la giocata prima di far scegliere i bersagli
            "play_errors": (
                {iid: err for iid in p.hand if (err := hand_play_error(state, p, iid))}
                if p.id == viewer_player_id else None
            ),
            # Costruzioni incomplete del Villaggio → perché ora non si possono
            # completare (null se si può): i client accendono solo le completabili
            "complete_errors": (
                {b.instance_id: building_complete_error(p, b.instance_id)
                 for b in p.field.village.buildings if not b.completed}
                if p.id == viewer_player_id else None
            ),
            "field": {
                "vanguard": [_warrior_view(w, p, viewer_player_id, bb) for w in p.field.vanguard],
                "bastion_left": {
                    "wall_count": len(p.field.bastion_left.walls),
                    "walls": (
                        [w.instance_id for w in p.field.bastion_left.walls]
                        if p.id == viewer_player_id else None
                    ),
                    "warriors": [_warrior_view(w, p, viewer_player_id, bb) for w in p.field.bastion_left.warriors],
                },
                "bastion_right": {
                    "wall_count": len(p.field.bastion_right.walls),
                    "walls": (
                        [w.instance_id for w in p.field.bastion_right.walls]
                        if p.id == viewer_player_id else None
                    ),
                    "warriors": [_warrior_view(w, p, viewer_player_id, bb) for w in p.field.bastion_right.warriors],
                },
                "village": {
                    "buildings": [_building_view(b, p if p.id == viewer_player_id else None) for b in p.field.village.buildings],
                },
            },
        }
        players_view.append(p_view)

    viewer = state.get_player(viewer_player_id) if viewer_player_id else None
    ps = state.pending_search
    search_deck = (
        _search_deck_view(state.deck_of(viewer_player_id), ps["condition"])
        if ps and ps.get("player_id") == viewer_player_id
        else None
    )

    return {
        "game_id": state.game_id,
        "turn": state.turn,
        "current_player_id": state.current_player.id,
        "phase": state.phase,
        "players": players_view,
        "deck_count": len(state.deck_of(viewer.id)) if viewer else len(state.deck),
        "discard_count": len(state.discards_of(viewer.id)) if viewer else len(state.discard_pile),
        "personal_decks": state.personal_decks,
        "winner_id": state.winner_id,
        "battles_remaining": state.battles_remaining,
        "recent_events": list(state.recent_events),
        "pending_search": ps,
        "search_deck": search_deck,
        "pending_interactions": state.pending_interactions,
        "tutorial": _tutorial_view(state),
        "bot_player_ids": list(state.bot_player_ids),
        "bot_difficulty": state.bot_difficulty if state.bot_player_ids else None,
        "mode": game_mode(state),
        # Campagna: tappa e ricompensa (a partita finita); il profilo resta sul server
        "campaign": {"stage_id": state.campaign["stage_id"], "reward": state.campaign.get("reward")}
                    if state.campaign else None,
        "chronicle": chronicle.view(state, viewer_player_id),
        "match_stats": state.match_stats,
        "eliminations": state.eliminations,
    }


def game_mode(state: GameState) -> str:
    """Tipo di partita, anche per quelle salvate prima del campo `mode`."""
    if state.mode:
        return state.mode
    if state.tutorial:
        return "tutorial"
    if state.game_id.startswith("vs-"):
        return "practice"
    return "lobby"


def _load_test_card_ids() -> list:
    """Carica la lista di base_card_id da assets/data/test_cards.json, o [] se assente/invalido."""
    import json, os
    path = os.path.join(os.path.dirname(__file__), "..", "assets", "data", "test_cards.json")
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except (FileNotFoundError, json.JSONDecodeError):
        return []


def _move_to_front(deck: list, base_card_ids: list) -> None:
    """Sposta in cima al mazzo la prima istanza di ciascun base_card_id richiesto."""
    from engine.deck import get_base_card_id
    insert_pos = 0
    for base_id in base_card_ids:
        for i in range(insert_pos, len(deck)):
            if get_base_card_id(deck[i]) == base_id:
                deck.insert(insert_pos, deck.pop(i))
                insert_pos += 1
                break


def _search_deck_view(deck: List[str], condition: dict) -> list:
    """Ritorna le carte del mazzo con flag 'matches', ordinate: matching prima."""
    from engine.deck import get_base_card_id
    from engine.cards import CARD_REGISTRY, WarriorCard

    ctype = condition.get("type")
    cvalue = condition.get("value")
    result = []
    for iid in deck:
        base_id = get_base_card_id(iid)
        card = CARD_REGISTRY.get(base_id)
        if card is None:
            continue
        if ctype == "subtype":
            matches = isinstance(card, WarriorCard) and card.subtype == cvalue
        elif ctype == "base_card_id":
            matches = base_id == cvalue
        else:
            matches = False
        result.append({
            "instance_id": iid,
            "base_card_id": base_id,
            "name": card.name,
            "type": card.type,
            "subtype": getattr(card, "subtype", None),
            "matches": matches,
        })
    result.sort(key=lambda x: 0 if x["matches"] else 1)
    return result


def _available_hordes(player: Player) -> list:
    """Ritorna le Orde disponibili per il giocatore con info sugli effetti.

    Un'opzione per ciascun Guerriero dell'Orda, senza deduplicare per
    horde_effect_id: effetti come quello di Patrizio ("+2 GIT a QUESTA
    carta") si applicano a un Guerriero specifico, quindi ogni copia è una
    scelta diversa anche se il testo dell'effetto è identico."""
    result = []
    for horde in player.check_horde_with_zones():
        warrior_data = []
        for w in horde["warriors"]:
            card = get_card(w.base_card_id)
            if not isinstance(card, WarriorCard):
                continue
            if player.has_active_trono(w.instance_id):
                # Effetto Orda già sempre attivo grazie al Trono: non riproponibile manualmente
                continue
            if card.horde_effect_id:
                warrior_data.append({
                    "instance_id": w.instance_id,
                    "base_card_id": w.base_card_id,
                    "name": card.name,
                    "horde_effect": card.horde_effect,
                    "active": w.horde_active,
                })
        horde_key = f"{horde['zone']}:{horde['species']}"
        if warrior_data:
            result.append({
                "species": horde["species"],
                "zone": horde["zone"],
                "warriors": warrior_data,
                "already_activated": horde_key in player.hordes_activated_this_turn,
            })
    return result


def _warrior_view(
    w: WarriorInstance,
    player: Optional[Player] = None,
    viewer_player_id: Optional[str] = None,
    battle_bonus: Optional[Dict[str, int]] = None,
) -> dict:
    card = get_card(w.base_card_id)
    bb = battle_bonus or {}
    return {
        "instance_id": w.instance_id,
        "base_card_id": w.base_card_id,
        "name": card.name if isinstance(card, WarriorCard) else w.base_card_id,
        "att": w.effective_att() + bb.get("att", 0),
        "git": w.effective_git() + bb.get("git", 0),
        "dif": w.effective_dif() + bb.get("dif", 0),
        "species": card.species if isinstance(card, WarriorCard) else None,
        "subtype": card.subtype if isinstance(card, WarriorCard) else None,
        "horde_active": w.horde_active,
        # L'Eroe conserva l'effetto Orda della Recluta sotto di lui: il client
        # mostra la Recluta (pubblica) su richiesta, propria o avversaria.
        "evolved_from": w.evolved_from,
        "assigned_cards": (
            [_assigned_card_view(iid, player, viewer_player_id) for iid in w.assigned_cards]
            if player is not None else []
        ),
    }


def _assigned_card_view(iid: str, player: Player, viewer_player_id: Optional[str] = None) -> dict:
    """
    Vista pubblica di una carta assegnata a un Guerriero.
    Due casi: Costruzione assegnata (es. Trono, sempre pubblica) oppure Muro
    assegnato (es. Arrampicarta, identità nascosta a chi non è il proprietario,
    come i Muri nei Bastioni).
    """
    from engine.deck import get_base_card_id
    base_id = get_base_card_id(iid)
    card = get_card(base_id)

    if isinstance(card, BuildingCard):
        b_inst = next((b for b in player.field.village.buildings if b.instance_id == iid), None)
        if b_inst is not None:
            return {
                "instance_id": iid,
                "base_card_id": base_id,
                "name": card.name,
                "type": card.type,
                "completed": b_inst.completed,
                "effect": card.complete_effect if b_inst.completed else card.base_effect,
            }

    # Muro assegnato: identità visibile solo al proprietario
    if player.id == viewer_player_id:
        return {
            "instance_id": iid,
            "base_card_id": base_id,
            "name": card.name if card else base_id,
            "type": "wall",
        }
    # Nascosto agli avversari: nessun instance_id, così non se ne può risalire
    # l'identità (come i Muri nel Bastione, esposti solo come wall_count)
    return {
        "instance_id": None,
        "base_card_id": None,
        "name": None,
        "type": "wall",
    }


def _building_view(b: BuildingInstance, player=None) -> dict:
    card = get_card(b.base_card_id)
    result = {
        "instance_id": b.instance_id,
        "base_card_id": b.base_card_id,
        "name": card.name if isinstance(card, BuildingCard) else b.base_card_id,
        "completed": b.completed,
        "effect": card.complete_effect if b.completed else card.base_effect
        if isinstance(card, BuildingCard) else "",
        "assigned_warrior": b.assigned_warrior,
    }
    if b.base_card_id == "arena" and player is not None:
        result["arena_available"] = not any(
            e.get("type") == "arena_used" and e.get("building_instance_id") == b.instance_id
            for e in player.active_effects
        )
    return result


# ---------------------------------------------------------------------------
# Bot casuale (per test — Fase 1 milestone)
# ---------------------------------------------------------------------------

def random_bot_turn(state: GameState) -> None:
    """
    Esegue un turno casuale per il giocatore corrente.
    Usato per la simulazione console della Fase 1.
    """
    player = state.current_player

    # Fase Azioni: prova a giocare carte
    for _ in range(player.actions_remaining):
        if not player.hand or player.actions_remaining <= 0:
            break
        _bot_try_action(state, player)

    # Fase Riposizionamento: sposta casualmente qualche guerriero
    _bot_reposition(state, player)

    # Fase Orda: attiva se disponibile
    _bot_try_horde(state, player)

    # Fase Battaglia: attacca se possibile
    targets = get_valid_attack_targets(state)
    if targets and state.battles_remaining > 0 and player.field.vanguard:
        t_idx, t_side = random.choice(targets)
        try:
            do_battle(state, player.id, t_idx, t_side)
        except ActionError:
            pass

    # Fine turno
    end_turn(state)


def _bot_try_action(state: GameState, player: Player) -> None:
    """Prova a eseguire un'azione casuale."""
    if not player.hand:
        return

    random.shuffle(player.hand)
    for iid in list(player.hand):
        base_id = get_base_card_id(iid)
        try:
            card = get_card(base_id)
        except KeyError:
            continue

        if isinstance(card, WarriorCard):
            if player.mana_remaining >= card.cost:
                region = random.choice(["vanguard", "bastion_left", "bastion_right"])
                try:
                    play_warrior(state, player.id, iid, region)
                    return
                except ActionError:
                    continue

        elif isinstance(card, BuildingCard):
            if player.mana_remaining >= card.cost:
                try:
                    play_building(state, player.id, iid)
                    return
                except ActionError:
                    continue

        elif isinstance(card, SpellCard):
            mages = player.mages_in_field()
            if len(mages) >= card.cost:
                # Scegli un target casuale per le magie che lo richiedono
                targets = [p for p in state.players if p.id != player.id and p.is_alive]
                kwargs: Dict[str, Any] = {}
                if targets:
                    t = random.choice(targets)
                    kwargs["target_player_id"] = t.id
                    kwargs["target_bastion_side"] = random.choice(["left", "right"])
                    kwargs["target_warrior_iid"] = None
                try:
                    play_spell(state, player.id, iid, **kwargs)
                    return
                except ActionError:
                    continue

    # Se non ha potuto giocare carte, prova a completare costruzioni
    for b in player.field.village.buildings:
        if not b.completed:
            base_id = b.base_card_id
            card = get_card(base_id)
            if isinstance(card, BuildingCard) and player.mana_remaining >= card.completion_cost:
                try:
                    complete_building(state, player.id, b.instance_id)
                    return
                except ActionError:
                    continue

    # Ultimo resort: aggiungi fino a 3 muri
    if player.hand:
        n = min(3, len(player.hand))
        chosen = random.sample(player.hand, n)
        walls = [{"instance_id": iid, "bastion": random.choice(["left", "right"])} for iid in chosen]
        try:
            add_wall(state, player.id, walls)
        except ActionError:
            pass


def _bot_reposition(state: GameState, player: Player) -> None:
    """Riposiziona casualmente qualche guerriero."""
    all_warriors = player.all_warriors()
    if not all_warriors:
        return
    w = random.choice(all_warriors)
    dest = random.choice(["vanguard", "bastion_left", "bastion_right"])
    try:
        reposition_warrior(state, player.id, w.instance_id, dest)
    except ActionError:
        pass


def _bot_try_horde(state: GameState, player: Player) -> None:
    """Attiva tutte le Orde disponibili (una per zona+specie)."""
    hordes = player.check_horde_with_zones()
    for horde in hordes:
        zone = horde["zone"]
        species = horde["species"]
        if f"{zone}:{species}" in player.hordes_activated_this_turn:
            continue
        for w in horde["warriors"]:
            card = get_card(w.base_card_id)
            if isinstance(card, WarriorCard) and card.horde_effect_id:
                try:
                    activate_horde(state, player.id, w.base_card_id, w.instance_id, zone=zone)
                    break
                except ActionError:
                    continue


# ---------------------------------------------------------------------------
# Simulazione console (milestone Fase 1)
# ---------------------------------------------------------------------------

def simulate_game(player_names: List[str], verbose: bool = True) -> str:
    """
    Simula una partita completa tra bot casuali.
    Ritorna il nome del vincitore.
    """
    state = create_game(player_names)

    if verbose:
        print(f"\n=== BARBACANE — Partita {state.game_id} ===")
        print(f"Giocatori: {', '.join(p.name for p in state.players)}")
        print(f"Primo giocatore: {state.current_player.name}\n")

    max_turns = 500  # sicurezza anti-loop infinito
    turn_count = 0

    while state.phase != "end" and turn_count < max_turns:
        turn_count += 1
        current = state.current_player
        if verbose:
            print(f"--- Turno {state.turn} | {current.name} | "
                  f"Vite: {[f'{p.name}:{p.lives}' for p in state.players]} ---")

        random_bot_turn(state)

        if state.winner_id:
            break

    winner = state.get_player(state.winner_id) if state.winner_id else None
    # Fallback: se al limite di turni, vince chi ha più vite
    if winner is None:
        alive = state.alive_players()
        if alive:
            winner = max(alive, key=lambda p: p.lives)
    winner_name = winner.name if winner else "Nessuno (pareggio)"

    if verbose:
        print(f"\n=== FINE PARTITA (turno {state.turn}) ===")
        print(f"Vincitore: {winner_name}")
        for p in state.players:
            print(f"  {p.name}: {p.lives} Vite")

    return winner_name


if __name__ == "__main__":
    simulate_game(["Alice", "Bob"], verbose=True)
