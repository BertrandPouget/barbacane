"""
Mazzi personali: regole di costruzione, rarità e mazzi tematici.

I numeri stanno tutti in assets/data/decks.json, che leggono anche i client
(frontend/shared/campaign.js ripete gli stessi controlli per mostrarli mentre
si costruisce): qui c'è la versione che fa fede.

La rarità di una carta non è un dato a parte: è il numero di copie che ha nel
mazzo comune (`copies` in cards.json).
"""

from __future__ import annotations
import json
import os
import random
from typing import Dict, List, Optional

from engine.cards import CARD_REGISTRY, CardDef, WarriorCard, SpellCard, BuildingCard

_DATA_PATH = os.path.join(os.path.dirname(__file__), "..", "assets", "data", "decks.json")

with open(_DATA_PATH, encoding="utf-8") as _f:
    _DATA = json.load(_f)

RULES: dict = _DATA["rules"]
DECK_SIZE: int = RULES["size"]
THEMES: Dict[str, dict] = {t["id"]: t for t in _DATA["themes"]}
# Mazzi di partenza della campagna: come i tematici, con meno carte forti
STARTERS: Dict[str, dict] = {s["theme"]: s for s in _DATA["starters"]}

_RARITY_BY_COPIES = {4: "comune", 3: "non_comune", 2: "rara"}
SPECIES = ("elfo", "nano", "maga", "umano")


def rarity(card: CardDef) -> str:
    return _RARITY_BY_COPIES[card.copies]


def max_copies(card_id: str) -> int:
    """Copie della carta ammesse in un mazzo (e quindi utili in una collezione)."""
    card = CARD_REGISTRY[card_id]
    recruit = isinstance(card, WarriorCard) and card.subtype == "recruit"
    return RULES["max_copies"]["recluta" if recruit else rarity(card)]


def clean(cards: Optional[dict]) -> Dict[str, int]:
    """Copie per carta, senza voci sconosciute, vuote o non numeriche: ciò che
    arriva da un client si usa solo dopo essere passato da qui."""
    out: Dict[str, int] = {}
    for card_id, n in (cards or {}).items():
        if card_id in CARD_REGISTRY and isinstance(n, int) and not isinstance(n, bool) and n > 0:
            out[card_id] = min(n, 99)
    return out


def deck_errors(cards: Dict[str, int], owned: Optional[Dict[str, int]] = None) -> List[str]:
    """Perché questo mazzo non si può usare (lista vuota: è regolare).
    `owned`: copie possedute, se il mazzo deve venire da una collezione."""
    errors: List[str] = []
    name = lambda cid: CARD_REGISTRY[cid].name

    total = sum(cards.values())
    if total != DECK_SIZE:
        errors.append(f"Il mazzo deve avere esattamente {DECK_SIZE} carte: ne ha {total}.")
    for cid, n in cards.items():
        if n > max_copies(cid):
            errors.append(f"Troppe copie di {name(cid)}: {n}, il massimo è {max_copies(cid)}.")
        if owned is not None and n > owned.get(cid, 0):
            have = owned.get(cid, 0)
            errors.append(f"Di {name(cid)} hai solo {have} {'copia' if have == 1 else 'copie'}." if have
                          else f"Non possiedi {name(cid)}.")

    warriors = {cid: n for cid, n in cards.items() if isinstance(CARD_REGISTRY[cid], WarriorCard)}
    species = {CARD_REGISTRY[cid].species for cid in warriors}
    if len(species) > RULES["max_species"]:
        errors.append(f"I Guerrieri possono essere di {RULES['max_species']} Specie al massimo: queste sono {len(species)}.")
    recruits = sum(n for cid, n in warriors.items() if CARD_REGISTRY[cid].subtype == "recruit")
    if recruits < RULES["min_recruits"]:
        errors.append(f"Servono almeno {RULES['min_recruits']} Reclute: ne hai {recruits}.")
    for cid, n in warriors.items():
        base = CARD_REGISTRY[cid].evolves_from
        if base and n > cards.get(base, 0):
            errors.append(f"{name(cid)} ha bisogno di almeno altrettante copie di {name(base)}.")

    spells = {cid: n for cid, n in cards.items() if isinstance(CARD_REGISTRY[cid], SpellCard)}
    if sum(spells.values()) > RULES["max_spells"]:
        errors.append(f"Troppe Magie: {sum(spells.values())}, il massimo è {RULES['max_spells']}.")
    buildings = sum(n for cid, n in cards.items() if isinstance(CARD_REGISTRY[cid], BuildingCard))
    if buildings > RULES["max_buildings"]:
        errors.append(f"Troppe Costruzioni: {buildings}, il massimo è {RULES['max_buildings']}.")
    if spells:
        mages = sum(n for cid, n in warriors.items()
                    if CARD_REGISTRY[cid].species == "maga" and CARD_REGISTRY[cid].subtype == "recruit")
        if mages < RULES["min_mages_for_spells"]:
            errors.append(f"Per usare le Magie servono almeno {RULES['min_mages_for_spells']} Maghe tra le Reclute: "
                          f"ne hai {mages}.")
    return errors


def theme_deck(theme_id: str) -> dict:
    """Mazzo tematico pronto, nel formato di create_game."""
    theme = THEMES[theme_id]
    return {"name": theme["name"], "theme": theme_id, "cards": dict(theme["cards"])}


def random_theme(exclude: Optional[List[str]] = None) -> str:
    """Un mazzo tematico a caso, se possibile diverso da quelli già al tavolo."""
    free = [t for t in THEMES if t not in (exclude or [])]
    return random.choice(free or list(THEMES))
