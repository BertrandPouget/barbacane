"""
Campagna: tappe, profilo del giocatore (collezione, mazzi, Monete) e ricompense.

Tappe, pacchetti e premi stanno in assets/data/campaign.json. Qui non si tocca il
database: le funzioni lavorano sul dizionario del profilo, che server/storage.py
legge e salva.

Profilo: {"cards": {base_card_id: copie}, "coins", "packs": {pack_id: quanti},
"decks": [{"id", "name", "cards"}], "wins": {stage_id: vittorie}, "starter": tema}
"""

from __future__ import annotations
import json
import os
import random
import uuid
from typing import Dict, List, Optional

from engine.cards import CARD_REGISTRY
from engine.deck import get_base_card_id, make_wall_instance
from engine.deckbuilding import STARTERS, THEMES, clean, deck_errors, max_copies, rarity
from engine.game import create_game
from engine.models import BuildingInstance, GameState

_DATA_PATH = os.path.join(os.path.dirname(__file__), "..", "assets", "data", "campaign.json")

with open(_DATA_PATH, encoding="utf-8") as _f:
    _DATA = json.load(_f)

STAGES: List[dict] = _DATA["stages"]
STAGE_BY_ID: Dict[str, dict] = {s["id"]: s for s in STAGES}
PACKS: Dict[str, dict] = {p["id"]: p for p in _DATA["packs"]}
COINS: dict = _DATA["coins"]
DUPLICATE_COINS: int = _DATA["duplicate_coins"]

MAX_DECKS = 20
DECK_NAME_LENGTH = 24


class CampaignError(ValueError):
    """Richiesta non valida: il messaggio è per il giocatore."""


# ---------------------------------------------------------------------------
# Profilo
# ---------------------------------------------------------------------------

def new_profile() -> dict:
    return {"cards": {}, "coins": 0, "packs": {}, "decks": [], "wins": {}, "starter": None}


def choose_starter(profile: dict, theme_id: str) -> None:
    """Collezione iniziale: le carte del mazzo di partenza scelto, già montato."""
    if profile["starter"]:
        raise CampaignError("Hai già scelto il tuo mazzo di partenza.")
    starter = STARTERS.get(theme_id)
    if starter is None:
        raise CampaignError("Mazzo di partenza sconosciuto.")
    profile["starter"] = theme_id
    for cid, n in starter["cards"].items():
        profile["cards"][cid] = max(n, profile["cards"].get(cid, 0))
    profile["decks"].append({"id": uuid.uuid4().hex[:8], "name": starter["name"], "cards": dict(starter["cards"])})


def get_deck(profile: dict, deck_id: str) -> dict:
    deck = next((d for d in profile["decks"] if d["id"] == deck_id), None)
    if deck is None:
        raise CampaignError("Mazzo non trovato.")
    return deck


def save_deck(profile: dict, deck_id: Optional[str], name: str, cards: Optional[dict]) -> dict:
    """Crea o aggiorna un mazzo. Si salva anche incompleto o irregolare (è una
    bozza): la regolarità si controlla quando lo si porta in partita."""
    name = " ".join((name or "").split())[:DECK_NAME_LENGTH].strip() or "Mazzo senza nome"
    if deck_id:
        deck = get_deck(profile, deck_id)
    else:
        if len(profile["decks"]) >= MAX_DECKS:
            raise CampaignError(f"Puoi tenere al massimo {MAX_DECKS} mazzi: eliminane uno.")
        deck = {"id": uuid.uuid4().hex[:8]}
        profile["decks"].append(deck)
    deck["name"] = name
    deck["cards"] = clean(cards)
    return deck


def delete_deck(profile: dict, deck_id: str) -> None:
    profile["decks"].remove(get_deck(profile, deck_id))


def playable_deck(profile: dict, deck_id: str, owned_only: bool) -> dict:
    """Il mazzo nel formato di create_game, se è regolare. `owned_only`: nella
    campagna valgono solo le carte possedute, nelle lobby tutte."""
    deck = get_deck(profile, deck_id)
    errors = deck_errors(deck["cards"], profile["cards"] if owned_only else None)
    if errors:
        raise CampaignError(f"«{deck['name']}» non si può usare. {errors[0]}")
    return {"name": deck["name"], "cards": dict(deck["cards"])}


# ---------------------------------------------------------------------------
# Tappe
# ---------------------------------------------------------------------------

def opens_after(stage: dict) -> Optional[str]:
    """La tappa da vincere per aprire questa: quella indicata in `after`, altrimenti
    la precedente sulla strada principale (le deviazioni, `side`, non la sbarrano)."""
    if "after" in stage:
        return stage["after"]
    road = [s["id"] for s in STAGES if not s.get("side")]
    i = road.index(stage["id"])
    return road[i - 1] if i else None


def is_unlocked(profile: dict, stage_id: str) -> bool:
    """Una tappa già vinta resta aperta anche se poi la strada cambia."""
    stage = STAGE_BY_ID.get(stage_id)
    if stage is None or not profile["starter"]:
        return False
    before = opens_after(stage)
    return before is None or bool(profile["wins"].get(before) or profile["wins"].get(stage_id))


def _foe_deck(foe: dict) -> dict:
    kind, _, theme = foe["deck"].rpartition(":")
    source = STARTERS[theme] if kind == "starter" else THEMES[theme]
    return {"name": source["name"], "cards": dict(source["cards"])}


def create_stage_game(stage_id: str, deck: dict, player_name: str, profile_id: Optional[str]) -> GameState:
    """Partita di una tappa: il giocatore è sempre il primo posto (player_1)."""
    stage = STAGE_BY_ID.get(stage_id)
    if stage is None:
        raise CampaignError("Tappa sconosciuta.")
    foes = stage["foes"]
    state = create_game(
        [player_name or "Tu", *(f["name"] for f in foes)],
        game_id=f"cp-{uuid.uuid4().hex[:8]}",
        decks=[deck, *(_foe_deck(f) for f in foes)],
        first_player=0 if stage.get("first") else None,
    )
    state.mode = "campaign"
    state.bot_player_ids = [p.id for p in state.players[1:]]
    state.bot_difficulty = stage["difficulty"]
    state.campaign = {"profile_id": profile_id, "stage_id": stage_id, "reward": None}
    _apply_rules(state, stage)
    return state


def _apply_rules(state: GameState, stage: dict) -> None:
    """Condizioni speciali della tappa: `rules` (my_walls, my_lives) per il giocatore,
    e per ogni avversario le sue (walls, lives, buildings). Le carte vengono sempre dal
    mazzo di chi le riceve, così il conto delle carte in gioco torna."""
    mine = stage.get("rules", {})
    for player, extra in zip(state.players, [{"walls": mine.get("my_walls", 0), "lives": mine.get("my_lives", 0)},
                                             *stage["foes"]]):
        delta = extra.get("walls", 0)
        for bastion in (player.field.bastion_left, player.field.bastion_right):
            for _ in range(max(0, delta)):
                bastion.walls.append(make_wall_instance(player.deck.pop(0)))
            for _ in range(min(len(bastion.walls), max(0, -delta))):
                player.discard_pile.append(bastion.walls.pop().instance_id)
        for _ in range(extra.get("lives", 0)):
            player.life_cards.append(player.deck.pop(0))
        for building in extra.get("buildings", []):
            iid = next((c for c in player.deck if get_base_card_id(c) == building["id"]), None)
            if iid is None:
                continue
            player.deck.remove(iid)
            player.field.village.buildings.append(BuildingInstance(
                instance_id=iid, base_card_id=building["id"], completed=building.get("completed", False)))


# ---------------------------------------------------------------------------
# Ricompense e pacchetti
# ---------------------------------------------------------------------------

def _add_card(profile: dict, card_id: str) -> dict:
    """Aggiunge una copia; oltre il massimo utile in un mazzo diventa Monete."""
    have = profile["cards"].get(card_id, 0)
    if have >= max_copies(card_id):
        profile["coins"] += DUPLICATE_COINS
        return {"id": card_id, "coins": DUPLICATE_COINS}
    profile["cards"][card_id] = have + 1
    return {"id": card_id, "new": have == 0}


def grant_reward(profile: dict, state: GameState) -> Optional[dict]:
    """Ricompensa di una partita di campagna finita (None se non spetta niente).
    La prima vittoria di una tappa dà il premio pieno, le altre partite Monete;
    chi abbandona non prende nulla."""
    stage = STAGE_BY_ID.get((state.campaign or {}).get("stage_id"))
    if stage is None or not state.winner_id:
        return None
    me = state.players[0]
    if any(e["player_id"] == me.id and e.get("abandoned") for e in state.eliminations):
        return None
    if state.winner_id != me.id:
        profile["coins"] += COINS["loss"]
        return {"won": False, "first": False, "coins": COINS["loss"], "cards": [], "packs": []}
    first = not profile["wins"].get(stage["id"])
    profile["wins"][stage["id"]] = profile["wins"].get(stage["id"], 0) + 1
    if not first:
        profile["coins"] += COINS["win"]
        return {"won": True, "first": False, "coins": COINS["win"], "cards": [], "packs": []}
    reward = stage["reward"]
    profile["coins"] += reward["coins"]
    for pack in reward["packs"]:
        profile["packs"][pack] = profile["packs"].get(pack, 0) + 1
    cards = [_add_card(profile, cid) for cid, n in reward["cards"].items() for _ in range(n)]
    return {"won": True, "first": True, "coins": reward["coins"], "cards": cards, "packs": list(reward["packs"])}


def _matches(card, slot: dict) -> bool:
    return (all(getattr(card, key, None) == slot[key] for key in ("type", "species", "subtype") if key in slot)
            and ("rarity" not in slot or rarity(card) == slot["rarity"]))


def _draw_slot(profile: dict, slot: dict) -> str:
    """Una carta per la casella del pacchetto: finché ce ne sono, solo carte di
    cui serve ancora una copia, e più facilmente quelle che mancano del tutto."""
    pool = [c.id for c in CARD_REGISTRY.values() if _matches(c, slot) or ("or" in slot and _matches(c, slot["or"]))]
    missing = {cid: max_copies(cid) - profile["cards"].get(cid, 0) for cid in pool}
    useful = [cid for cid in pool if missing[cid] > 0]
    if not useful:
        return random.choice(pool)
    return random.choices(useful, [missing[cid] for cid in useful])[0]


def buy_pack(profile: dict, pack_id: str) -> None:
    pack = PACKS.get(pack_id)
    if pack is None:
        raise CampaignError("Pacchetto sconosciuto.")
    if not profile["starter"]:
        raise CampaignError("Prima scegli il tuo mazzo di partenza.")
    if profile["coins"] < pack["price"]:
        raise CampaignError(f"Ti mancano {pack['price'] - profile['coins']} Monete.")
    profile["coins"] -= pack["price"]
    profile["packs"][pack_id] = profile["packs"].get(pack_id, 0) + 1


def open_pack(profile: dict, pack_id: str) -> List[dict]:
    """Apre un pacchetto posseduto: [{"id", "new"} o {"id", "coins"}]."""
    if pack_id not in PACKS or not profile["packs"].get(pack_id):
        raise CampaignError("Non hai questo pacchetto.")
    profile["packs"][pack_id] -= 1
    if not profile["packs"][pack_id]:
        del profile["packs"][pack_id]
    return [_add_card(profile, _draw_slot(profile, slot)) for slot in PACKS[pack_id]["slots"]]
