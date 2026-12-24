"""
Endpoint REST e WebSocket di Barbacane.
"""

from __future__ import annotations
import asyncio
import logging
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from server.storage import save_game, load_game, init_db, save_player, load_profile, update_profile
from engine import campaign
from engine.deckbuilding import THEMES, theme_deck
from engine.game import (
    public_state,
    do_battle,
    end_turn,
    check_fucina_after_action,
    abandon_game,
    create_practice_game,
    game_mode,
)
from engine import chronicle
from engine.bot import run_bot_turn, settle_pending, waiting_for_human
from engine.actions import (
    ActionError,
    play_warrior,
    play_building,
    play_spell,
    complete_building,
    add_wall,
    reposition_warrior,
    activate_horde,
    evolve_warrior,
    recast_spell,
    eracle_destroy,
    arena_activate,
    decimo_take_fossato,
    giulio_search,
)
from server.lobby import (
    create_lobby,
    join_lobby,
    get_lobby,
    start_game,
    add_bot,
    remove_bot,
    reorder_players,
    set_bot_difficulty,
    set_personal_decks,
    set_deck,
    authenticate_player,
    generate_session_token,
    rematch,
    leave_lobby,
)
from server.ws_manager import manager
from engine.pending import (
    resolve_search as _resolve_search_action,
    resolve_biblioteca as _resolve_biblioteca_action,
    resolve_agilpesca as _resolve_agilpesca_action,
    resolve_velocemento as _resolve_velocemento_action,
    resolve_cardo_move as _resolve_cardo_move_action,
    resolve_magiscudo_counter as _resolve_magiscudo_counter_action,
    resolve_malcomune as _resolve_malcomune_action,
)
from engine.tutorial import (
    DEFAULT_TUTORIAL_ID,
    create_tutorial_game,
    advance_info_step,
)
import engine.tutorial as tutorial_engine

router = APIRouter()


# ---------------------------------------------------------------------------
# Timer helpers
# ---------------------------------------------------------------------------

async def _on_turn_expire(game_id: str, player_id: str) -> None:
    """Forza la fine del turno allo scadere del timer (120s senza azioni)."""
    state = load_game(game_id)
    if state is None or state.winner_id or state.phase == "end":
        return
    if state.current_player.id != player_id:
        return  # turno già passato

    try:
        state.recent_events = []
        end_turn(state)
        chronicle.sync(state)
        _save_state(state)
        await _broadcast_state(game_id, state, "end_turn", {"turn_ended": True, "auto": True})

        if not state.winner_id:
            await _start_turn_timer(game_id, state)
        _schedule_bot_turn(state)
    except Exception as e:
        logger.error("[timer] Errore nel forzare fine turno %s: %s", game_id, e)


def _save_state(state) -> None:
    """Salva la partita dopo una mossa. Se era una tappa della campagna ed è
    appena finita assegna prima la ricompensa, una volta sola: resta scritta
    nello stato, da dove la leggono i client."""
    if state.winner_id and state.campaign and state.campaign.get("reward") is None:
        try:
            done = update_profile(lambda data: campaign.grant_reward(data, state),
                                  profile_id=state.campaign["profile_id"])
            state.campaign["reward"] = (done and done[1]) or {}
        except Exception as e:
            logger.error("[campaign] Ricompensa non assegnata per %s: %s", state.game_id, e)
    save_game(state, status="finished" if state.winner_id else "playing")


# Contatore degli aggiornamenti inviati per ogni partita: il racconto passo
# passo del turno di un Bot si interrompe se nel frattempo il tavolo riceve
# uno stato più recente (es. un giocatore abbandona), per non riportarlo indietro.
_game_versions: Dict[str, int] = {}


async def _broadcast_state(game_id: str, state, action: Optional[str], result: dict) -> None:
    """Invia a ogni giocatore connesso la propria vista dello stato."""
    _game_versions[game_id] = _game_versions.get(game_id, 0) + 1
    for pid in manager.connected_players(game_id):
        await manager.send_to_player(game_id, pid, {
            "type": "state_update",
            "action": action,
            "result": result,
            "state": public_state(state, pid),
        })


async def _start_turn_timer(game_id: str, state) -> None:
    """Avvia il timer del turno corrente se abilitato."""
    if state.winner_id or state.turn_timer <= 0:
        manager.cancel_turn_timer(game_id)
        return
    await manager.broadcast(game_id, {
        "type": "turn_started",
        "player_id": state.current_player.id,
        "seconds": state.turn_timer,
    })
    await manager.start_turn_timer(
        game_id,
        state.current_player.id,
        seconds=state.turn_timer,
        on_expire_callback=_on_turn_expire,
    )

# ---------------------------------------------------------------------------
# Modelli richiesta
# ---------------------------------------------------------------------------

class CreateLobbyRequest(BaseModel):
    player_name: str
    turn_timer: int = 0
    personal_decks: bool = False


class JoinLobbyRequest(BaseModel):
    lobby_code: str
    player_name: str


class StartGameRequest(BaseModel):
    lobby_code: str
    session_token: str


class LobbyEditRequest(BaseModel):
    """Modifica della sala d'attesa da parte del creatore."""
    lobby_code: str
    session_token: str
    bot_id: Optional[str] = None       # remove_bot
    order: List[str] = []              # reorder: tutti i player_id nel nuovo ordine
    difficulty: Optional[str] = None   # bot_difficulty
    personal_decks: bool = False       # personal_decks


class LobbyDeckRequest(BaseModel):
    """Mazzo personale in sala d'attesa: un tematico oppure uno del proprio profilo."""
    lobby_code: str
    session_token: str
    theme_id: Optional[str] = None
    code: Optional[str] = None         # codice del profilo, con deck_id
    deck_id: Optional[str] = None
    bot_id: Optional[str] = None       # il mazzo è per questo Bot (solo il creatore)


class GameActionRequest(BaseModel):
    game_id: str
    session_token: str
    action: str  # play_warrior | play_spell | play_building | complete_building | add_wall | reposition | horde | evolve | battle | end_turn
    params: Dict[str, Any] = {}


# ---------------------------------------------------------------------------
# REST: Lobby
# ---------------------------------------------------------------------------

@router.post("/lobby/create")
async def api_create_lobby(req: CreateLobbyRequest):
    result = create_lobby(req.player_name, req.turn_timer, req.personal_decks)
    return result


@router.post("/lobby/join")
async def api_join_lobby(req: JoinLobbyRequest):
    try:
        result = join_lobby(req.lobby_code, req.player_name)
        return result
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.get("/lobby/{lobby_code}")
async def api_get_lobby(lobby_code: str):
    lobby = get_lobby(lobby_code)
    if lobby is None:
        raise HTTPException(404, "Lobby non trovata")
    return lobby.to_dict()


def _edit_lobby(req: LobbyEditRequest, edit) -> dict:
    auth = authenticate_player(req.session_token)
    if auth is None:
        raise HTTPException(401, "Token non valido")
    try:
        return edit(auth[1]).to_dict()
    except (ValueError, PermissionError) as e:
        raise HTTPException(400, str(e))


@router.post("/lobby/add_bot")
async def api_lobby_add_bot(req: LobbyEditRequest):
    return _edit_lobby(req, lambda pid: add_bot(req.lobby_code, pid))


@router.post("/lobby/remove_bot")
async def api_lobby_remove_bot(req: LobbyEditRequest):
    return _edit_lobby(req, lambda pid: remove_bot(req.lobby_code, pid, req.bot_id or ""))


@router.post("/lobby/reorder")
async def api_lobby_reorder(req: LobbyEditRequest):
    return _edit_lobby(req, lambda pid: reorder_players(req.lobby_code, pid, req.order))


@router.post("/lobby/bot_difficulty")
async def api_lobby_bot_difficulty(req: LobbyEditRequest):
    return _edit_lobby(req, lambda pid: set_bot_difficulty(req.lobby_code, pid, req.difficulty or ""))


@router.post("/lobby/personal_decks")
async def api_lobby_personal_decks(req: LobbyEditRequest):
    return _edit_lobby(req, lambda pid: set_personal_decks(req.lobby_code, pid, req.personal_decks))


@router.post("/lobby/deck")
async def api_lobby_deck(req: LobbyDeckRequest):
    if req.theme_id:
        if req.theme_id not in THEMES:
            raise HTTPException(400, "Mazzo tematico sconosciuto.")
        deck = theme_deck(req.theme_id)
    else:
        found = load_profile(req.code or "")
        if found is None:
            raise HTTPException(404, "Profilo non trovato.")
        try:
            deck = campaign.playable_deck(found[1], req.deck_id or "", owned_only=False)
        except campaign.CampaignError as e:
            raise HTTPException(400, str(e))
    return _edit_lobby(req, lambda pid: set_deck(req.lobby_code, pid, deck, req.bot_id))


@router.post("/lobby/leave")
async def api_lobby_leave(req: StartGameRequest):
    auth = authenticate_player(req.session_token)
    if auth is None or auth[0] is None:
        return {"ok": True}  # sala già chiusa: niente da fare
    try:
        leave_lobby(auth[0], auth[1])
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True}


@router.post("/lobby/start")
async def api_start_game(req: StartGameRequest):
    auth = authenticate_player(req.session_token)
    if auth is None:
        raise HTTPException(401, "Token non valido")
    _, player_id = auth

    try:
        state = start_game(req.lobby_code, player_id)
    except (ValueError, PermissionError) as e:
        raise HTTPException(400, str(e))

    # Salva nel DB
    chronicle.sync(state)
    save_game(state, lobby_code=req.lobby_code, status="playing")

    # Salva i giocatori nel DB per la riconnessione
    lobby = get_lobby(req.lobby_code)
    if lobby:
        for lp in lobby.players:
            if not lp.is_bot:
                save_player(state.game_id, lp.player_id, lp.name, lp.session_token)

    # Invia a ogni giocatore connesso la propria vista personalizzata
    for pid in manager.connected_players(state.game_id):
        await manager.send_to_player(state.game_id, pid, {
            "type": "game_started",
            "state": public_state(state, pid),
        })

    # Avvia il timer per il primo turno
    await _start_turn_timer(state.game_id, state)

    return {"game_id": state.game_id, "state": public_state(state, player_id)}


# ---------------------------------------------------------------------------
# REST: Tutorial (modalità singolo giocatore scriptata)
# ---------------------------------------------------------------------------

class TutorialStartRequest(BaseModel):
    tutorial_id: str = DEFAULT_TUTORIAL_ID
    player_name: str = "Tu"


@router.post("/tutorial/start")
async def api_start_tutorial(req: TutorialStartRequest):
    try:
        state = create_tutorial_game(req.tutorial_id, player_name=req.player_name)
    except ValueError as e:
        raise HTTPException(400, str(e))

    chronicle.sync(state)
    session_token = generate_session_token()
    # La riga del giocatore ha una FK su games(game_id): la partita va salvata
    # per prima, altrimenti su Postgres (produzione) l'INSERT fallisce.
    save_game(state, status="playing")
    save_player(state.game_id, "player_1", state.players[0].name, session_token)

    return {
        "game_id": state.game_id,
        "player_id": "player_1",
        "session_token": session_token,
        "state": public_state(state, "player_1"),
    }


# ---------------------------------------------------------------------------
# REST: Partita di pratica contro un Bot
# ---------------------------------------------------------------------------

def start_solo_game(state) -> dict:
    """Salva una partita in solitaria appena creata: i dati di accesso per il client."""
    chronicle.sync(state)
    session_token = generate_session_token()
    # La riga del giocatore ha una FK su games(game_id): la partita va salvata
    # per prima, altrimenti su Postgres (produzione) l'INSERT fallisce.
    save_game(state, status="playing")
    save_player(state.game_id, "player_1", state.players[0].name, session_token)
    return {
        "game_id": state.game_id,
        "player_id": "player_1",
        "session_token": session_token,
        "state": public_state(state, "player_1"),
    }


class PracticeStartRequest(BaseModel):
    player_name: str = "Tu"
    difficulty: str = "normal"  # "easy" | "normal" | "hard"
    num_bots: int = 1  # 1–3: partita da 2 a 4 giocatori


@router.post("/practice/start")
async def api_start_practice(req: PracticeStartRequest):
    if not 1 <= req.num_bots <= 3:
        raise HTTPException(400, "I Bot possono essere da 1 a 3.")
    return start_solo_game(create_practice_game(req.player_name, req.difficulty, num_bots=req.num_bots))


# ---------------------------------------------------------------------------
# REST: Rivincita
# ---------------------------------------------------------------------------

class RematchRequest(BaseModel):
    game_id: str
    session_token: str


@router.post("/game/rematch")
async def api_rematch(req: RematchRequest):
    """Rivincita di una partita finita.

    - Giocatore singolo: nuova partita contro gli stessi Bot (stessi nomi e
      difficoltà), pronta da giocare.
    - Multigiocatore: nuova sala d'attesa con le stesse impostazioni. Il primo
      che la chiede la crea, gli altri ricevono l'invito via WebSocket e,
      accettandolo, ci entrano con questa stessa chiamata.
    """
    state = load_game(req.game_id)
    if state is None:
        raise HTTPException(404, "La partita non è più disponibile.")
    auth = authenticate_player(req.session_token)
    if auth is None:
        raise HTTPException(401, "Token non valido")
    _, player_id = auth
    if not state.winner_id:
        raise HTTPException(400, "La partita non è ancora finita.")

    mode = game_mode(state)
    if mode == "practice":
        me = state.get_player(player_id)
        bots = [p for p in state.players if state.is_bot(p.id)]
        new_state = create_practice_game(
            me.name if me else "Tu", state.bot_difficulty,
            num_bots=len(bots), bot_names=[b.name for b in bots],
        )
        return {"mode": "practice", **start_solo_game(new_state)}

    if mode == "campaign":
        # Stessa tappa con lo stesso mazzo
        me = state.players[0]
        new_state = campaign.create_stage_game(state.campaign["stage_id"], state.deck_lists[me.id],
                                               me.name, state.campaign["profile_id"])
        return {"mode": "practice", **start_solo_game(new_state)}

    if mode != "lobby":
        raise HTTPException(400, "Rivincita non disponibile per questa partita.")
    try:
        res = rematch(state, player_id)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if res["created"]:
        await manager.broadcast(req.game_id, {
            "type": "rematch_offer",
            "player_id": player_id,
            "lobby_code": res["lobby_code"],
        })
    return {"mode": "lobby", **res}


# ---------------------------------------------------------------------------
# REST: Stato partita
# ---------------------------------------------------------------------------

@router.get("/game/{game_id}")
async def api_get_game(game_id: str, session_token: Optional[str] = None):
    state = load_game(game_id)
    if state is None:
        raise HTTPException(404, "Partita non trovata")

    viewer_id = None
    if session_token:
        auth = authenticate_player(session_token)
        if auth:
            _, viewer_id = auth

    return public_state(state, viewer_id)


# ---------------------------------------------------------------------------
# REST: Azione di gioco
# ---------------------------------------------------------------------------

@router.post("/game/action")
async def api_game_action(req: GameActionRequest):
    state = load_game(req.game_id)
    if state is None:
        raise HTTPException(404, "Partita non trovata")

    auth = authenticate_player(req.session_token)
    if auth is None:
        raise HTTPException(401, "Token non valido")
    _, player_id = auth

    try:
        result = _dispatch_action(state, player_id, req.action, req.params)
    except ActionError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        raise HTTPException(500, f"Errore interno: {e}")

    # Salva e invia a ogni giocatore la propria vista personalizzata
    _save_state(state)
    await _broadcast_state(req.game_id, state, req.action, result)

    # Timer: riavvia quando il turno cambia davvero (non se cardo_move è in attesa)
    if result.get("turn_ended") or result.get("auto_end_turn") or state.winner_id:
        await _start_turn_timer(req.game_id, state)
    _schedule_bot_turn(state)

    return {"result": result, "state": public_state(state, player_id)}


_ACTION_CONSUMING = {"play_warrior", "play_spell", "play_building", "complete_building", "add_wall", "evolve",
                     "arena_activate"}

# Mappa delle fasi richieste per le azioni principali
_PHASE_REQUIRED = {
    "play_warrior":       "action",
    "play_spell":         "action",
    "play_building":      "action",
    "complete_building":  "action",
    "add_wall":           "action",
    "evolve":             "action",
    "arena_activate":     "action",
    "reposition":         "schieramento",
    "horde":              "schieramento",
    "battle":             "battaglia",
}


def _dispatch_action(state, player_id: str, action: str, params: dict) -> dict:
    """Smista l'azione al handler appropriato e ne racconta l'esito nella
    cronaca della partita."""
    state.recent_events = []
    result = _dispatch(state, player_id, action, params)
    chronicle.sync(state)
    return result


def _dispatch(state, player_id: str, action: str, params: dict) -> dict:

    # Abbandono: consentito in qualsiasi momento (anche fuori dal proprio turno
    # o con interazioni pendenti), quindi va gestito prima di ogni altro controllo.
    if action == "leave_game":
        return abandon_game(state, player_id)

    # Tutorial: consenti solo l'azione richiesta dallo step corrente dello script
    if state.tutorial and not state.tutorial.get("completed"):
        _tut_err = tutorial_engine.validate_action(state, action, params)
        if _tut_err:
            raise ActionError(_tut_err)

    # Azzera carta eterea se il giocatore consuma un'azione senza giocarla
    _ETHEREAL_BREAKING = {
        "play_warrior", "play_spell", "play_building",
        "complete_building", "add_wall", "evolve", "arena_activate",
        "battle", "end_turn", "next_phase",
    }
    _player = state.get_player(player_id)
    if _player and _player.ethereal_card and action in _ETHEREAL_BREAKING:
        _playing_ethereal = (
            action in ("play_warrior", "play_spell", "play_building")
            and params.get("instance_id") == _player.ethereal_card
        ) or (
            action == "evolve"
            and params.get("hero_instance_id") == _player.ethereal_card
        )
        if not _playing_ethereal:
            _player.ethereal_card = None

    # Azzera ethereal_complete se il giocatore fa altro invece di completare quella costruzione.
    # Esenzioni: complete_building sulla costruzione corretta (passo finale),
    #            play_building sulla stessa carta (passo intermedio: la carta viene piazzata prima di poter essere completata).
    if _player and _player.ethereal_complete and action in _ETHEREAL_BREAKING:
        _completing_ethereal = (
            action == "complete_building"
            and params.get("building_instance_id") == _player.ethereal_complete
        )
        _playing_to_complete = (
            action == "play_building"
            and params.get("instance_id") == _player.ethereal_complete
        )
        if not _completing_ethereal and not _playing_to_complete:
            _player.ethereal_complete = None

    if state.pending_search and action != "resolve_search":
        raise ActionError("C'è una ricerca in attesa di risoluzione.")

    # Una ricerca in sospeso ha la precedenza sulle interazioni:
    # resolve_search non va bloccato da queste,
    # altrimenti le due si bloccano a vicenda.
    if state.pending_interactions and not (state.pending_search and action == "resolve_search"):
        _pending_type = state.pending_interactions[0].get("type", "")
        _allowed = {
            "biblioteca_discard": "resolve_biblioteca",
            "biblioteca_wall": "resolve_biblioteca",
            "cardo_move": "resolve_cardo_move",
            "agilpesca_discard": "resolve_agilpesca",
            "magiscudo_counter": "resolve_magiscudo_counter",
            "malcomune_discard": "resolve_malcomune",
            "evelyn_recast": "recast_spell",
        }.get(_pending_type)
        if _allowed and action != _allowed:
            if _pending_type in ("biblioteca_discard", "biblioteca_wall"):
                raise ActionError("C'è un'interazione Biblioteca in attesa di risoluzione.")
            elif _pending_type == "agilpesca_discard":
                raise ActionError("Devi scegliere una carta da scartare (Agilpesca).")
            elif _pending_type == "magiscudo_counter":
                raise ActionError("In attesa della risposta di Magiscudo del bersaglio.")
            elif _pending_type == "malcomune_discard":
                raise ActionError("In attesa della scelta del Guerriero da scartare (Malcomune).")
            elif _pending_type == "evelyn_recast":
                raise ActionError("Orda di Evelyn: devi rigiocare la Magia (o rinunciare).")
            else:
                raise ActionError("C'è un'interazione Cardo in attesa di risoluzione.")

    if _player and _player.pending_velocemento_buildings and action != "resolve_velocemento":
        raise ActionError("Devi scegliere una Costruzione da rendere Eterea (Velocemento).")

    # Verifica che l'azione sia disponibile nella fase corrente del turno
    _required_phase = _PHASE_REQUIRED.get(action)
    if _required_phase and state.phase != _required_phase:
        _phase_names = {"action": "Azioni", "schieramento": "Schieramento", "battaglia": "Battaglia"}
        raise ActionError(
            f"Azione non disponibile in fase {_phase_names.get(state.phase, state.phase)}. "
            f"Richiesta fase: {_phase_names.get(_required_phase, _required_phase)}."
        )

    handlers = {
        "play_warrior": lambda: play_warrior(
            state, player_id,
            params["instance_id"],
            params.get("region", "vanguard"),
        ),
        "play_spell": lambda: play_spell(
            state, player_id,
            params["instance_id"],
            **{k: v for k, v in params.items() if k != "instance_id"},
        ),
        "play_building": lambda: play_building(
            state, player_id,
            params["instance_id"],
            params.get("target_warrior_iid"),
        ),
        "complete_building": lambda: complete_building(
            state, player_id,
            params["building_instance_id"],
        ),
        "add_wall": lambda: add_wall(
            state, player_id,
            params["walls"],
        ),
        "reposition": lambda: reposition_warrior(
            state, player_id,
            params["warrior_instance_id"],
            params["destination"],
        ),
        "horde": lambda: activate_horde(
            state, player_id,
            params["horde_card_id"],
            params.get("warrior_instance_id"),
            **{k: v for k, v in params.items()
               if k not in ("horde_card_id", "warrior_instance_id")},
        ),
        "evolve": lambda: evolve_warrior(
            state, player_id,
            params["recruit_instance_id"],
            params["hero_instance_id"],
        ),
        "battle": lambda: do_battle(
            state, player_id,
            params["defender_player_index"],
            params.get("defender_bastion_side", "left"),
        ),
        "recast_spell": lambda: recast_spell(
            state, player_id,
            params["base_card_id"],
            **{k: v for k, v in params.items() if k != "base_card_id"},
        ),
        "eracle_destroy": lambda: eracle_destroy(
            state, player_id,
            params["building_instance_id"],
            params["target_player_id"],
        ),
        "resolve_search": lambda: _resolve_search_action(
            state, player_id, params.get("chosen_iid"),
        ),
        "resolve_biblioteca": lambda: _resolve_biblioteca_action(
            state, player_id, params,
        ),
        "resolve_velocemento": lambda: _resolve_velocemento_action(
            state, player_id, params,
        ),
        "resolve_agilpesca": lambda: _resolve_agilpesca_action(
            state, player_id, params,
        ),
        "arena_activate": lambda: arena_activate(
            state, player_id,
            params["building_instance_id"],
            params["own_warrior_iid"],
            params["target_warrior_iid"],
            params["target_player_id"],
        ),
        "decimo_take_fossato": lambda: decimo_take_fossato(
            state, player_id,
            params["building_instance_id"],
            params["target_player_id"],
            params["bastion"],
        ),
        "giulio_search": lambda: giulio_search(state, player_id),
        "resolve_cardo_move": lambda: _resolve_cardo_move_action(
            state, player_id, params,
        ),
        "resolve_magiscudo_counter": lambda: _resolve_magiscudo_counter_action(
            state, player_id, params,
        ),
        "resolve_malcomune": lambda: _resolve_malcomune_action(
            state, player_id, params,
        ),
        "next_phase": lambda: _next_phase_action(state, player_id),
        "end_turn": lambda: _end_turn_action(state, player_id),
        "tutorial_next": lambda: _tutorial_next_action(state, player_id),
        "tutorial_prev": lambda: _tutorial_prev_action(state, player_id),
    }
    if action not in handlers:
        raise ActionError(f"Azione sconosciuta: {action}")
    result = handlers[action]()

    # Fucina base: after 2nd action used, roll a die for possible 3rd action
    if action in _ACTION_CONSUMING:
        player = state.get_player(player_id)
        if player and state.current_player.id == player_id:
            fucina_res = check_fucina_after_action(state, player)
            if fucina_res:
                result["fucina"] = fucina_res

    # Dopo la battaglia (o eracle_destroy), fine turno automatica se non ci sono
    # più battaglie disponibili e nessun eracle_destroy in attesa di scelta.
    # Nei tutorial la fine turno automatica è disattivata: "Fine Turno" è un
    # obiettivo del copione, che subito dopo gioca il turno del Manichino.
    if action in ("battle", "eracle_destroy") and not state.winner_id and not state.tutorial:
        eracle_pending = action == "battle" and result.get("eracle_destroy_triggered", False)
        if state.battles_remaining <= 0 and not eracle_pending:
            end_turn(state)
            # Se end_turn ha aggiunto cardo_move, il turno non è ancora cambiato
            cardo_move_added = any(i.get("type") == "cardo_move" for i in state.pending_interactions)
            if not cardo_move_added:
                result["auto_end_turn"] = True

    # Tutorial: se questa azione era quella richiesta dallo step corrente, avanza
    if state.tutorial and not state.tutorial.get("completed") and action not in ("tutorial_next", "tutorial_prev"):
        tut_result = tutorial_engine.advance_after_action(state, action, params)
        if tut_result:
            result["tutorial"] = tut_result

    # Partita di pratica contro i Bot: risolvi subito ogni interazione/ricerca
    # pendente che li riguarda (es. Magiscudo contro una tua Magia, anche nel
    # tuo stesso turno). Se ora tocca a un Bot, il suo turno NON si gioca qui:
    # lo avvia _schedule_bot_turn dopo il salvataggio, così il giocatore
    # vede prima il passaggio di turno e poi le mosse del Bot.
    if state.bot_player_ids and not state.winner_id:
        settle_pending(state)

    return result


def _tutorial_next_action(state, player_id: str) -> dict:
    if state.get_player(player_id) is None:
        raise ActionError("Giocatore non trovato.")
    return advance_info_step(state)


def _tutorial_prev_action(state, player_id: str) -> dict:
    if state.get_player(player_id) is None:
        raise ActionError("Giocatore non trovato.")
    return tutorial_engine.go_back(state)


# Il turno di un Bot viene calcolato tutto insieme e poi mostrato al tavolo un
# passo alla volta (azioni, riposizionamento, Orda, Battaglia), così chi guarda
# capisce cosa è successo invece di vedere il campo cambiare di colpo.
# _BOT_THINK_SECONDS: attesa minima prima della prima mossa, pensiero incluso
# (il giocatore deve avere il tempo di vedere il banner del cambio turno);
# _BOT_STEP_SECONDS: pausa tra una mossa e la successiva.
_BOT_THINK_SECONDS = 1.0
_BOT_STEP_SECONDS = 1.1
# Durata della finestra del dado nei client (frontend/shared/dice.js): il Bot aspetta
# che i dadi di fine turno dell'umano (Granaio) siano finiti prima di muovere.
_BOT_DICE_SECONDS = 4.6
# Durata del segnaturno nei client (DURATION in frontend/shared/turndial.js):
# compare quando inizia un nuovo turno di gioco, fino al turno 10.
_BOT_DIAL_SECONDS = 2.7
_bot_turns_running: set = set()
_bot_tasks: set = set()


def _schedule_bot_turn(state) -> None:
    """Se in questa partita di pratica tocca a un Bot, avvia il suo turno in
    background (un solo turno alla volta per partita). Va chiamata DOPO aver
    salvato e inviato lo stato: il turno del Bot riparte dallo stato salvato.
    Con più Bot di fila, ognuno avvia il successivo al termine del proprio."""
    if not state.bot_player_ids or state.winner_id:
        return
    if not state.is_bot(state.current_player.id) or state.game_id in _bot_turns_running:
        return
    # Una Magia del Bot aspetta la risposta di un umano (Magiscudo, Malcomune):
    # il turno riprende da qui quando avrà risposto.
    if waiting_for_human(state):
        return
    # Senza nessun umano connesso i Bot non giocano da soli tra loro: la
    # partita riprende dal punto in cui era alla riconnessione.
    if not manager.connected_players(state.game_id):
        return
    _bot_turns_running.add(state.game_id)
    task = asyncio.create_task(_play_bot_turn(state.game_id))
    _bot_tasks.add(task)  # riferimento forte: asyncio tiene solo riferimenti deboli ai task
    task.add_done_callback(_bot_tasks.discard)


async def _play_bot_turn(game_id: str) -> None:
    loop = asyncio.get_running_loop()
    started = loop.time()
    played = False
    try:
        state = load_game(game_id)
        if state is None or state.winner_id or not state.is_bot(state.current_player.id):
            return
        # Tiri di dado dell'umano appena arrivati al tavolo (prima del calcolo,
        # che non svuota recent_events ma ci aggiunge i tiri del Bot)
        human_rolls = sum(1 for ev in state.recent_events
                          if ev.get("type") == "die" and ev.get("roll_id")
                          and not state.is_bot(ev.get("player_id")))
        # Il Bot apre il turno di gioco e non ha ancora mosso (dopo l'intestazione
        # del suo turno, in cronaca, al più i tiri di inizio turno): nei client
        # sta girando il segnaturno
        opener = state.first_player_index
        while not state.players[opener].is_alive:
            opener = (opener + 1) % len(state.players)
        head = next((i for i in range(len(state.chronicle) - 1, -1, -1)
                     if state.chronicle[i].get("kind") == "turn"), None)
        new_round = (state.current_player.id == state.players[opener].id and state.turn <= 10
                     and head is not None and state.chronicle[head].get("player_id") == state.current_player.id
                     and all(e.get("kind") != "action" for e in state.chronicle[head + 1:]))
        # Già raccontati e inviati: svuotati, così un secondo Bot di fila non
        # li riconta né li rimanda
        state.recent_events = []
        # Fotografie del tavolo dopo ogni mossa del Bot che arricchisce la cronaca
        steps = []

        def on_step() -> None:
            told = len(state.chronicle)
            chronicle.sync(state)
            if len(state.chronicle) > told:
                steps.append(state.model_copy(deep=True))

        # Il calcolo gira in un thread, per non bloccare il server per le
        # altre partite. Risolve anche le interazioni che genera, sue o degli
        # altri Bot; se ne resta una per un umano, il turno rimane aperto.
        await asyncio.to_thread(run_bot_turn, state, state.bot_difficulty, on_step)
        chronicle.sync(state)

        # Lo stato finale si salva subito: il racconto qui sotto invia solo
        # fotografie intermedie, e chi si riconnette nel frattempo riceve già
        # lo stato vero.
        _save_state(state)
        played = True
        version = _game_versions.get(game_id, 0)

        remaining = (_BOT_THINK_SECONDS + human_rolls * _BOT_DICE_SECONDS
                     + (_BOT_DIAL_SECONDS if new_round else 0) - (loop.time() - started))
        if remaining > 0:
            await asyncio.sleep(remaining)
        for snap in steps:
            if _game_versions.get(game_id, 0) != version:
                break  # il tavolo ha già ricevuto uno stato più recente
            for pid in manager.connected_players(game_id):
                await manager.send_to_player(game_id, pid, {
                    "type": "state_update",
                    "action": "bot_step",
                    "result": {},
                    "state": public_state(snap, pid),
                })
            await asyncio.sleep(_BOT_STEP_SECONDS)

        if _game_versions.get(game_id, 0) == version:
            await _broadcast_state(game_id, state, "bot_turn", {})
        # Multigiocatore con timer: riparte per chi gioca dopo il Bot
        await _start_turn_timer(game_id, state)
    except Exception as e:
        logger.error("[bot] Errore nel turno del Bot %s: %s", game_id, e)
    finally:
        _bot_turns_running.discard(game_id)
    if played:
        # Dallo stato salvato: durante il racconto qualcuno può aver agito
        latest = load_game(game_id)
        if latest is not None:
            _schedule_bot_turn(latest)


def _next_phase_action(state, player_id: str) -> dict:
    if state.current_player.id != player_id:
        raise ActionError("Non è il tuo turno.")
    if state.phase == "action":
        state.phase = "schieramento"
        return {"phase": "schieramento"}
    elif state.phase == "schieramento":
        state.phase = "battaglia"
        return {"phase": "battaglia"}
    raise ActionError("Non puoi avanzare la fase da questa posizione.")


def _end_turn_action(state, player_id: str) -> dict:
    if state.current_player.id != player_id:
        raise ActionError("Non è il tuo turno.")
    end_turn(state)
    if any(i.get("type") == "cardo_move" for i in state.pending_interactions):
        return {"cardo_move_pending": True}
    return {"turn_ended": True}


# ---------------------------------------------------------------------------
# WebSocket
# ---------------------------------------------------------------------------

@router.websocket("/ws/{game_id}/{player_id}")
async def websocket_endpoint(websocket: WebSocket, game_id: str, player_id: str):
    await manager.connect(game_id, player_id, websocket)

    state = load_game(game_id)
    is_tutorial = bool(state and state.tutorial)

    # Avvisa gli altri della connessione. Nei tutorial (partita scriptata in
    # solitaria contro il Manichino) l'evento è solo rumore: comparirebbe ogni
    # volta che si entra in un tutorial o in una partita successiva, dando la
    # falsa impressione che qualcosa non vada.
    if not is_tutorial:
        await manager.broadcast(game_id, {
            "type": "player_connected",
            "player_id": player_id,
        })

    # Invia lo stato corrente al giocatore appena connesso
    if state:
        await manager.send_to_player(game_id, player_id, {
            "type": "state_update",
            "state": public_state(state, player_id),
        })
        # Riconnessione a una partita rimasta al turno del Bot (es. server
        # riavviato mentre il Bot pensava): riprende da dove si era fermato.
        _schedule_bot_turn(state)

    try:
        while True:
            data = await websocket.receive_json()
            await _handle_ws_message(game_id, player_id, data)
    except WebSocketDisconnect:
        # Se nel frattempo il giocatore si è riconnesso, questa è la vecchia
        # connessione: non va tolta quella nuova né annunciata l'uscita.
        if manager.disconnect(game_id, player_id, websocket) and not is_tutorial:
            await manager.broadcast(game_id, {
                "type": "player_disconnected",
                "player_id": player_id,
            })


async def _handle_ws_message(game_id: str, player_id: str, data: dict) -> None:
    """Processa i messaggi ricevuti via WebSocket."""
    msg_type = data.get("type")

    if msg_type == "action":
        state = load_game(game_id)
        if state is None:
            await manager.send_to_player(game_id, player_id, {
                "type": "error", "message": "Partita non trovata"
            })
            return

        action = data.get("action")
        try:
            result = _dispatch_action(state, player_id, action, data.get("params", {}))
            _save_state(state)
            # Invia a ogni giocatore connesso la propria vista personalizzata
            await _broadcast_state(game_id, state, action, result)
            # Timer: riavvia quando il turno cambia davvero (non se cardo_move è in attesa)
            if result.get("turn_ended") or result.get("auto_end_turn") or state.winner_id:
                await _start_turn_timer(game_id, state)
            _schedule_bot_turn(state)
        except ActionError as e:
            await manager.send_to_player(game_id, player_id, {
                "type": "error", "message": str(e)
            })
        except Exception as e:
            logger.error("[ws] Errore interno action=%s game=%s: %s", action, game_id, e)
            await manager.send_to_player(game_id, player_id, {
                "type": "error", "message": f"Errore interno: {e}"
            })

    elif msg_type == "ping":
        await manager.send_to_player(game_id, player_id, {"type": "pong"})
