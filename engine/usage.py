"""
Uso delle carte in una partita, ricavato dal registro delle mosse (`state.log`).

Il log contiene già tutto (pescate iniziali comprese), quindi si conta una volta
sola a partita finita: il motore non tiene contatori e le regole non ne sanno
nulla. Una mossa nuova che sposta una carta va raccontata nel log e contata qui.

Contatori per carta (solo quelli diversi da zero):
    o  copie nella mano iniziale          c  Costruzioni completate
    d  copie arrivate in mano in tutto    x  Magie lanciate con il Prodigio
    p  copie giocate (Magie, Guerrieri,   h  Orde attivate con questa carta
       evoluzioni, Costruzioni)           t  turno della prima giocata
    w  copie usate come Muro              r  revisione della carta (card_revisions)
"""

from __future__ import annotations
import hashlib
import json
import os
from typing import Any, Dict, Tuple

from engine.deck import get_base_card_id
from engine.models import GameState

_CARDS_FILE = os.path.join(os.path.dirname(__file__), "..", "assets", "data", "cards.json")
_NOT_RULES = {"name", "mini_name"}  # campi che non cambiano il valore in gioco della carta

_revisions: Dict[str, Tuple[str, dict]] = {}


def card_revisions() -> Dict[str, Tuple[str, dict]]:
    """{card_id: (revisione, definizione)}. La revisione cambia quando in
    cards.json cambia qualcosa che conta (costo, Caratteristiche, testo, copie):
    così i numeri di una carta ritoccata non si mescolano con quelli di prima."""
    if not _revisions:
        with open(_CARDS_FILE, encoding="utf-8") as f:
            data = json.load(f)
        for card in (*data["warriors"], *data["spells"], *data["buildings"]):
            rules = {k: v for k, v in card.items() if k not in _NOT_RULES and v is not None}
            text = json.dumps(rules, ensure_ascii=False, sort_keys=True)
            _revisions[card["id"]] = (hashlib.sha256(text.encode()).hexdigest()[:8], card)
    return _revisions


def is_test_game(state: GameState) -> bool:
    """Partite truccate dalla modalità Test: le loro carte non dicono nulla."""
    return any(p.name in ("Test", "Test2") for p in state.players)


def card_usage(state: GameState) -> Dict[str, Dict[str, Dict[str, Any]]]:
    """{player_id: {card_id: contatori}} per tutta la partita."""
    revisions = card_revisions()
    out: Dict[str, Dict[str, Dict[str, Any]]] = {p.id: {} for p in state.players}
    dealt = set()  # chi ha già ricevuto la mano iniziale (la sua prima pescata)

    def count(pid: str, card: Any, key: str) -> Dict[str, Any]:
        base = card if card in revisions else get_base_card_id(card or "")
        if pid not in out or base not in revisions:
            return {}
        entry = out[pid].setdefault(base, {"r": revisions[base][0]})
        entry[key] = entry.get(key, 0) + 1
        return entry

    for e in state.log:
        pid, a, d = e.player_id, e.action, e.detail
        played = None
        if a == "draw":
            for iid in d.get("cards") or []:
                count(pid, iid, "d")
                if pid not in dealt:
                    count(pid, iid, "o")
            dealt.add(pid)
        elif a == "search":
            count(pid, d.get("card"), "d")
        elif a in ("play_warrior", "play_building", "play_spell"):
            played = d.get("card")
        elif a == "evolve_warrior":
            played = d.get("hero")
        elif a == "magiscudo_counter":
            played = "magiscudo"  # giocato in risposta: il log cita la Magia fermata
        elif a == "complete_building":
            count(pid, d.get("card"), "c")
        elif a == "add_wall":
            for w in d.get("walls") or []:
                count(pid, w.get("card"), "w")
        elif a == "biblioteca_wall":
            count(pid, d.get("card"), "w")
        elif a == "activate_horde":
            count(pid, d.get("horde_card"), "h")
        if played:
            count(pid, played, "p").setdefault("t", e.turn)
            if d.get("prodigy"):
                count(pid, played, "x")
    return out
