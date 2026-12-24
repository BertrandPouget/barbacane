"""
Gestione dei mazzi:
- Generazione delle 200 istanze del mazzo comune a partire da cards.json
- Mazzi personali (un mazzo per giocatore, regole in engine/deckbuilding.py)
- Shuffle
- Pesca (con riciclo degli scarti se il mazzo finisce)
"""

from __future__ import annotations
import random
from typing import Dict, List, Optional

from engine.cards import CARD_REGISTRY, CardDef
from engine.models import (
    GameState,
    OWNER_SPAN,
    WarriorInstance,
    BuildingInstance,
    WallInstance,
)


def build_instance_registry(card_registry=None) -> Dict[str, CardDef]:
    """
    Genera il mapping instance_id → CardDef per tutte le 200 carte.
    Gli ID sono nel formato "{base_card_id}_{numero_copia}".
    Ritorna il dizionario instance_id → CardDef.
    """
    if card_registry is None:
        card_registry = CARD_REGISTRY
    instances: Dict[str, CardDef] = {}
    for card in card_registry.values():
        for i in range(1, card.copies + 1):
            iid = f"{card.id}_{i}"
            instances[iid] = card
    return instances


# Registry globale instance_id → CardDef (costruito alla prima chiamata)
_INSTANCE_REGISTRY: Optional[Dict[str, CardDef]] = None


def get_instance_registry() -> Dict[str, CardDef]:
    global _INSTANCE_REGISTRY
    if _INSTANCE_REGISTRY is None:
        _INSTANCE_REGISTRY = build_instance_registry()
    return _INSTANCE_REGISTRY


def get_base_card_id(instance_id: str) -> str:
    """Estrae il base_card_id da un instance_id (es. 'patrizio_3' → 'patrizio')."""
    parts = instance_id.rsplit("_", 1)
    return parts[0]


def build_deck() -> List[str]:
    """
    Costruisce e mescola il mazzo di 200 carte.
    Ritorna una lista di instance_ids (l'inizio della lista è la cima del mazzo).
    """
    reg = get_instance_registry()
    deck = list(reg.keys())
    random.shuffle(deck)
    return deck


def build_personal_deck(seat: int, cards: Dict[str, int]) -> List[str]:
    """
    Mazzo personale, mescolato, del giocatore al posto `seat` (indice in
    state.players). `cards`: copie per base_card_id. I numeri di copia sono
    diversi per ogni posto: dicono di chi è la carta (GameState.discard).
    """
    deck = [f"{base_id}_{seat * OWNER_SPAN + i}"
            for base_id, copies in cards.items() for i in range(1, copies + 1)]
    random.shuffle(deck)
    return deck


def draw_cards(state: GameState, player_id: str, count: int) -> List[str]:
    """
    Pesca `count` carte dal mazzo per il giocatore `player_id`.
    Se il mazzo è vuoto, ricicla gli scarti (con shuffle).
    Ritorna la lista degli instance_ids pescati.
    """
    player = state.get_player(player_id)
    if player is None:
        raise ValueError(f"Giocatore non trovato: {player_id}")

    deck, discards = state.deck_of(player_id), state.discards_of(player_id)
    drawn: List[str] = []
    for _ in range(count):
        if not deck:
            if not discards:
                break  # nessuna carta disponibile
            # Ricicla il mazzo
            deck.extend(discards)
            discards.clear()
            random.shuffle(deck)

        card_id = deck.pop(0)
        drawn.append(card_id)
        player.hand.append(card_id)

    state.add_log(player_id, "draw", cards=drawn, count=len(drawn))
    return drawn


def draw_to_hand_limit(state: GameState, player_id: str, limit: int = 5) -> List[str]:
    """Pesca carte fino a raggiungere `limit` carte in mano (senza scartare l'eccesso)."""
    player = state.get_player(player_id)
    if player is None:
        raise ValueError(f"Giocatore non trovato: {player_id}")
    deficit = max(0, limit - len(player.hand))
    if deficit == 0:
        return []
    return draw_cards(state, player_id, deficit)




def make_warrior_instance(instance_id: str) -> WarriorInstance:
    """Crea un WarriorInstance da un instance_id."""
    return WarriorInstance(
        instance_id=instance_id,
        base_card_id=get_base_card_id(instance_id),
    )


def make_building_instance(instance_id: str) -> BuildingInstance:
    """Crea un BuildingInstance da un instance_id."""
    base_id = get_base_card_id(instance_id)
    from engine.cards import get_card, BuildingCard
    card = get_card(base_id)
    auto = getattr(card, "auto_complete", False)
    return BuildingInstance(
        instance_id=instance_id,
        base_card_id=base_id,
        completed=auto,  # Cardo/Decumano completano immediatamente
    )


def make_wall_instance(instance_id: str, durability: int = 1) -> WallInstance:
    """Crea un WallInstance da un instance_id."""
    return WallInstance(
        instance_id=instance_id,
        base_card_id=get_base_card_id(instance_id),
        durability=durability,
    )
