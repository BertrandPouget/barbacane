"""
Validazione e applicazione delle azioni del giocatore.

Azioni disponibili per turno (fino a 2):
1. play_card      – Gioca una carta dalla mano
2. complete_building – Completa una Costruzione nel Villaggio
3. add_wall       – Aggiungi una carta dalla mano come Muro a un Bastione

Altre operazioni (non consumano azione):
- reposition      – Sposta Guerrieri tra Avanscoperta e Bastioni
- activate_horde  – Attiva un effetto Orda
- battle          – Attacca un Bastione avversario
"""

from __future__ import annotations
from typing import Any, Dict, Optional

from engine.models import (
    GameState,
    Player,
    WarriorInstance,
    BuildingInstance,
)
from engine.cards import get_card, CARD_REGISTRY, WarriorCard, SpellCard, BuildingCard
from engine.deck import (
    make_warrior_instance,
    make_building_instance,
    make_wall_instance,
    get_base_card_id,
)
from engine.effects import (
    apply_effect,
    EFFECT_REGISTRY,
    _reassign_buildings,
    _unassign_building,
    _d10_event,
)
import random as _random


# ---------------------------------------------------------------------------
# Errori di validazione
# ---------------------------------------------------------------------------

class ActionError(Exception):
    """Azione non valida."""
    pass


# ---------------------------------------------------------------------------
# Validazioni comuni
# ---------------------------------------------------------------------------

def _require_current_player(state: GameState, player_id: str) -> Player:
    if state.current_player.id != player_id:
        raise ActionError("Non è il tuo turno.")
    return state.current_player


def _require_actions(player: Player, count: int = 1) -> None:
    if player.actions_remaining < count:
        raise ActionError(f"Azioni rimanenti insufficienti: {player.actions_remaining}.")


def _require_in_hand(player: Player, instance_id: str) -> None:
    if instance_id not in player.hand:
        raise ActionError(f"La carta {instance_id} non è nella tua mano.")


def _has_effect(player: Player, effect_type: str) -> bool:
    return any(e.get("type") == effect_type for e in player.active_effects)


def _reinhold_discount(player: Player) -> int:
    """Orda di Reinhold: il costo per giocare o completare Costruzioni è ridotto."""
    return sum(e.get("discount", 0) for e in player.active_effects
               if e.get("type") == "reinhold_building_discount")


def building_play_cost(player: Player, card: BuildingCard) -> int:
    return max(0, card.cost - _reinhold_discount(player))


def building_completion_cost(player: Player, card: BuildingCard) -> int:
    return max(0, card.completion_cost - _reinhold_discount(player))


def _faust_free_action(player: Player) -> bool:
    """Orda di Faust: giocare Costruzioni non consuma Azioni."""
    return _has_effect(player, "faust_free_play_building")


def _joseph_free_action(player: Player) -> bool:
    """Orda di Joseph: completare Costruzioni non consuma Azioni."""
    return _has_effect(player, "joseph_free_complete_building")


# ---------------------------------------------------------------------------
# 1. Gioca Guerriero
# ---------------------------------------------------------------------------

def play_warrior(
    state: GameState,
    player_id: str,
    instance_id: str,
    region: str,  # "vanguard" | "bastion_left" | "bastion_right"
) -> dict:
    """
    Gioca un Guerriero dalla mano nel campo.
    - region: dove posizionarlo (Avanscoperta o Bastione).
    - Costo: Mana pari al costo della carta.
    - Consuma 1 Azione.
    """
    player = _require_current_player(state, player_id)
    is_ethereal = player.ethereal_card == instance_id
    if not is_ethereal:
        _require_actions(player)
    _require_in_hand(player, instance_id)

    base_id = get_base_card_id(instance_id)
    card = get_card(base_id)
    if not isinstance(card, WarriorCard):
        raise ActionError(f"{instance_id} non è un Guerriero.")
    if card.subtype == "hero":
        raise ActionError(f"{instance_id} è un Eroe e può essere giocato solo come evoluzione di una Recluta.")

    if region not in ("vanguard", "bastion_left", "bastion_right"):
        raise ActionError(f"Regione non valida: {region}.")

    # Costo Mana (azzerato se eterea)
    cost = card.cost if not is_ethereal else 0
    if player.mana_remaining < cost:
        raise ActionError(f"Mana insufficiente: {player.mana_remaining}/{cost}.")

    player.mana_remaining -= cost
    player.hand.remove(instance_id)
    if not is_ethereal:
        player.actions_remaining -= 1
    player.ethereal_card = None

    # Crea l'istanza e posiziona
    w_inst = make_warrior_instance(instance_id)
    _place_warrior_in_region(player, w_inst, region)

    state.add_log(player_id, "play_warrior", card=instance_id, region=region)
    return {"card": instance_id, "region": region, "mana_spent": cost}


def _place_warrior_in_region(player: Player, warrior: WarriorInstance, region: str) -> None:
    if region == "vanguard":
        player.field.vanguard.append(warrior)
    elif region == "bastion_left":
        player.field.bastion_left.warriors.append(warrior)
    elif region == "bastion_right":
        player.field.bastion_right.warriors.append(warrior)


# ---------------------------------------------------------------------------
# 2. Evolvi Guerriero (da Recluta a Eroe)
# ---------------------------------------------------------------------------

def evolve_warrior(
    state: GameState,
    player_id: str,
    recruit_instance_id: str,  # Recluta in campo
    hero_instance_id: str,      # Eroe in mano
) -> dict:
    """
    Evolve una Recluta in campo in un Eroe.
    L'Eroe viene posizionato sopra la Recluta, ereditandone Orda e carte assegnate.
    Costo: il costo dell'Eroe in Mana. Consuma 1 Azione (nessuna delle due se l'Eroe è Etereo).
    """
    player = _require_current_player(state, player_id)
    is_ethereal = player.ethereal_card == hero_instance_id
    if not is_ethereal:
        _require_actions(player)
    _require_in_hand(player, hero_instance_id)

    hero_base_id = get_base_card_id(hero_instance_id)
    hero_card = get_card(hero_base_id)
    if not isinstance(hero_card, WarriorCard) or hero_card.subtype != "hero":
        raise ActionError(f"{hero_instance_id} non è un Eroe.")

    # Trova la Recluta in campo
    recruit = None
    recruit_region = None
    for region_name, region_list in _warrior_regions(player):
        for w in region_list:
            if w.instance_id == recruit_instance_id:
                recruit = w
                recruit_region = region_name
                break
        if recruit:
            break

    if recruit is None:
        raise ActionError(f"Recluta {recruit_instance_id} non trovata in campo.")

    recruit_base_id = get_base_card_id(recruit_instance_id)
    recruit_card = get_card(recruit_base_id)
    if not isinstance(recruit_card, WarriorCard):
        raise ActionError("La carta in campo non è un Guerriero.")
    if recruit_card.evolves_into != hero_base_id:
        raise ActionError(f"{hero_base_id} non è l'evoluzione di {recruit_base_id}.")

    # Costo (azzerato se eterea)
    cost = hero_card.cost if not is_ethereal else 0
    if player.mana_remaining < cost:
        raise ActionError(f"Mana insufficiente: {player.mana_remaining}/{cost}.")

    player.mana_remaining -= cost
    player.hand.remove(hero_instance_id)
    if not is_ethereal:
        player.actions_remaining -= 1
    player.ethereal_card = None

    # Crea l'Eroe ereditando le proprietà della Recluta
    hero_inst = WarriorInstance(
        instance_id=hero_instance_id,
        base_card_id=hero_base_id,
        evolved_from=recruit_instance_id,
        assigned_cards=list(recruit.assigned_cards),
        temp_modifiers=dict(recruit.temp_modifiers),
        horde_active=recruit.horde_active,
    )

    # Sostituisce la Recluta nella stessa regione
    for region_name, region_list in _warrior_regions(player):
        if region_name == recruit_region:
            idx = region_list.index(recruit)
            region_list[idx] = hero_inst
            break

    _reassign_buildings(player, hero_instance_id, recruit.assigned_cards)

    # Aggiorna i riferimenti warrior_iid negli effetti orda stat
    for eff in player.active_effects:
        if eff.get("type") == "horde_stat_bonus" and eff.get("warrior_iid") == recruit_instance_id:
            eff["warrior_iid"] = hero_instance_id

    # La Recluta rimane "sotto" l'Eroe — tracciata da evolved_from, non negli scarti né in campo

    state.add_log(player_id, "evolve_warrior",
                  recruit=recruit_instance_id, hero=hero_instance_id, region=recruit_region)
    return {"recruit": recruit_instance_id, "hero": hero_instance_id, "region": recruit_region}


def _warrior_regions(player: Player):
    yield "vanguard", player.field.vanguard
    yield "bastion_left", player.field.bastion_left.warriors
    yield "bastion_right", player.field.bastion_right.warriors


# ---------------------------------------------------------------------------
# 3. Gioca Magia
# ---------------------------------------------------------------------------

def _can_counter_magiscudo(target: Player) -> bool:
    """True se il target ha Magiscudo in mano e ≥1 maga incantesimo in campo."""
    has_magiscudo = any(get_base_card_id(iid) == "magiscudo" for iid in target.hand)
    if not has_magiscudo:
        return False
    return target.mages_by_school().get("incantesimo", 0) >= 1


def _apply_spell_post_effects(
    state: GameState,
    player: Player,
    card_cost: int,
    card_school: str,
    base_id: str,
    instance_id: str,
    result: dict,
) -> None:
    """Applica gli effetti post-Magia: Araminta (ritorno in mano), Obelisco (D10), Evelyn (recast)."""
    araminta_eff = next(
        (e for e in player.active_effects
         if e.get("type") == "araminta_spell_return"
         and e.get("school") == card_school
         and card_cost <= e.get("cost", 1)),
        None,
    )
    if araminta_eff:
        if instance_id in state.discard_pile:
            state.discard_pile.remove(instance_id)
        player.hand.append(instance_id)
        result["returned_to_hand"] = True

    if not result.get("returned_to_hand"):
        for b_inst in player.field.village.buildings:
            if b_inst.base_card_id == "obelisco":
                roll = _random.randint(1, 10)
                threshold = 6 if b_inst.completed else 8
                returned = roll >= threshold
                if returned:
                    if instance_id in state.discard_pile:
                        state.discard_pile.remove(instance_id)
                    player.hand.append(instance_id)
                    result["returned_to_hand"] = True
                _d10_event(state, "obelisco", player.id, roll,
                           threshold=threshold, returned=returned)
                break

    evelyn_eff = next(
        (e for e in player.active_effects
         if e.get("type") == "evelyn_spell_double"
         and e.get("school") == card_school
         and card_cost <= e.get("cost", 1)),
        None,
    )
    if evelyn_eff and not result.get("returned_to_hand"):
        result["needs_recast"] = True
        result["recast_base_id"] = base_id
        state.pending_interactions.append({
            "type": "evelyn_recast",
            "player_id": player.id,
            "base_card_id": base_id,
        })


def _prodigy_active(player: Player, school: Optional[str], effective_cost: int) -> bool:
    """Regola del Prodigio: servono in campo almeno tante Maghe quanto il costo
    effettivo, di cui almeno una della Scuola della Magia."""
    return (
        player.mages_by_school().get(school, 0) >= 1
        and len(player.mages_in_field()) >= effective_cost
    )


def _madeleine_free_action(player: Player, card: SpellCard) -> bool:
    """Orda di Madeleine: gli Incantesimi a costo 1 non consumano Azioni."""
    return card.school == "incantesimo" and card.cost == 1 and any(
        e.get("type") == "madeleine_free_action" for e in player.active_effects
    )


def spell_prodigy_ready(player: Player, instance_id: str) -> bool:
    """True se giocando ora questa Magia dalla mano si attiverebbe il Prodigio
    (stessa regola di play_spell, senza consumare nulla). Usata dai client per
    la stella piena/vuota sulle Magie in mano."""
    card = get_card(get_base_card_id(instance_id))
    if not isinstance(card, SpellCard):
        return False
    if player.ethereal_card == instance_id:
        return _prodigy_active(player, card.school, card.cost)
    free = any(
        e.get("type") == "spell_free" and e.get("school") == card.school and e.get("uses", 0) > 0
        for e in player.active_effects
    )
    if free:
        return _prodigy_active(player, card.school, 0)
    cost_to_pay = max(0, card.cost - player.spell_cost_reductions.get(card.school, 0))
    return _prodigy_active(player, card.school, cost_to_pay)


def play_spell(
    state: GameState,
    player_id: str,
    instance_id: str,
    **kwargs: Any,  # parametri extra per l'effetto (target, ecc.)
) -> dict:
    """
    Gioca una Magia dalla mano.
    Costo: numero di Maghe in campo del costo della Magia.
    Prodigio: attivo se almeno una delle Maghe in campo è della Scuola della Magia.
    Consuma 1 Azione (non se Eterea o con l'Orda di Madeleine).
    """
    player = _require_current_player(state, player_id)
    is_ethereal = player.ethereal_card == instance_id
    _require_in_hand(player, instance_id)

    base_id = get_base_card_id(instance_id)
    card = get_card(base_id)
    if not isinstance(card, SpellCard):
        raise ActionError(f"{instance_id} non è una Magia.")
    uses_action = not is_ethereal and not _madeleine_free_action(player, card)
    if uses_action:
        _require_actions(player)

    cost = card.cost
    school = card.school

    # Conta Maghe in campo (serve anche per il prodigio delle carte eteree)
    mages = player.mages_in_field()
    mages_count = len(mages)

    if is_ethereal:
        cost_to_pay = 0
        free_effect = None
    else:
        # Controlla effetti "spell_free" (da Araminta, Madeleine ordes)
        free_effect = None
        for eff in player.active_effects:
            if eff.get("type") == "spell_free" and eff.get("school") == school and eff.get("uses", 0) > 0:
                free_effect = eff
                break

        if free_effect:
            cost_to_pay = 0
            free_effect["uses"] -= 1
            if free_effect["uses"] <= 0:
                player.active_effects.remove(free_effect)
        else:
            discount = player.spell_cost_reductions.get(school, 0)
            cost_to_pay = max(0, cost - discount)
            if mages_count < cost_to_pay:
                raise ActionError(f"Maghe insufficienti: {mages_count} disponibili, {cost_to_pay} richieste.")

    # Verifica Prodigio (basato sulle Maghe in campo, indipendentemente dall'eterea)
    prodigy = _prodigy_active(player, school, cost if is_ethereal else cost_to_pay)

    # Pre-validazione: vitalflusso richiede una Sorgiva completa propria
    # oppure, se il prodigio è attivo, almeno una Sorgiva avversaria da eliminare
    if base_id == "vitalflusso":
        has_own_sorgiva = any(
            b.base_card_id == "sorgiva" and b.completed
            for b in player.field.village.buildings
        )
        if not has_own_sorgiva:
            if not prodigy:
                raise ActionError("Non hai nessuna Sorgiva completa in campo.")
            has_enemy_sorgiva = any(
                b.base_card_id == "sorgiva"
                for p in state.players if p.id != player.id and p.is_alive
                for b in p.field.village.buildings
            )
            if not has_enemy_sorgiva:
                raise ActionError("Non hai nessuna Sorgiva completa in campo e nessun avversario ha Sorgive.")

    # Pre-validazione: malcomune richiede la scelta esplicita di un proprio Guerriero
    if base_id == "malcomune":
        own_warrior_iid = kwargs.get("own_warrior_iid")
        if not own_warrior_iid or not any(
            w.instance_id == own_warrior_iid for w in player.all_warriors()
        ):
            raise ActionError("Devi scegliere un tuo Guerriero in campo.")

    # Pre-validazione: equipotenza richiede la scelta esplicita di un proprio Guerriero
    if base_id == "equipotenza":
        own_warrior_iid = kwargs.get("own_warrior_iid")
        if not own_warrior_iid or not any(
            w.instance_id == own_warrior_iid for w in player.all_warriors()
        ):
            raise ActionError("Devi scegliere un tuo Guerriero in campo.")

    # Pre-validazione: regicidio richiede la scelta esplicita di un Trono in campo
    if base_id == "regicidio":
        any_trono = any(
            b.base_card_id == "trono"
            for p in state.players
            for b in p.field.village.buildings
        )
        if not any_trono:
            raise ActionError("Non ci sono Troni in campo da scartare.")
        target_player_id = kwargs.get("target_player_id")
        target_trono_iid = kwargs.get("target_trono_iid")
        target_p = state.get_player(target_player_id) if target_player_id else None
        valid_target = target_p is not None and any(
            b.base_card_id == "trono" and b.instance_id == target_trono_iid
            for b in target_p.field.village.buildings
        )
        if not valid_target:
            raise ActionError("Devi scegliere un Trono in campo da scartare.")

    # Pre-validazione: velocemento richiede almeno una Costruzione in mano
    if base_id == "velocemento":
        has_building = any(
            isinstance(get_card(get_base_card_id(iid)), BuildingCard)
            for iid in player.hand if iid != instance_id
        )
        if not has_building:
            raise ActionError("Non hai nessuna Costruzione in mano.")

    # Pre-validazione: arrampicarta richiede la scelta esplicita di un tuo Muro
    # e di un tuo Guerriero a cui assegnarlo
    if base_id == "arrampicarta":
        wall_instance_id = kwargs.get("wall_instance_id")
        warrior_iid = kwargs.get("warrior_iid")
        bastion_side = kwargs.get("bastion_side")
        if not wall_instance_id or not warrior_iid:
            raise ActionError("Devi scegliere un Muro e un Guerriero a cui assegnarlo.")
        if bastion_side:
            bastion = player.field.bastion_left if bastion_side == "left" else player.field.bastion_right
            wall_found = any(w.instance_id == wall_instance_id for w in bastion.walls)
        else:
            wall_found = any(
                w.instance_id == wall_instance_id
                for b in (player.field.bastion_left, player.field.bastion_right)
                for w in b.walls
            )
        if not wall_found:
            raise ActionError("Muro non trovato nel Bastione indicato.")
        if not any(w.instance_id == warrior_iid for w in player.all_warriors()):
            raise ActionError("Guerriero non trovato in campo.")

    # Rimuovi dalla mano e consuma azione
    player.hand.remove(instance_id)
    if uses_action:
        player.actions_remaining -= 1
    player.ethereal_card = None

    # Magiscudo Prodigio: offri al bersaglio la possibilità di reagire prima che l'effetto si applichi
    _target_pid = kwargs.get("target_player_id")
    if _target_pid and _target_pid != player_id:
        _target_p = state.get_player(_target_pid)
        _already_immune = _target_p and any(e.get("type") == "spell_immune" for e in _target_p.active_effects)
        if _target_p and _target_p.is_alive and not _already_immune and _can_counter_magiscudo(_target_p):
            state.discard_pile.append(instance_id)
            state.pending_interactions.insert(0, {
                "type": "magiscudo_counter",
                "player_id": _target_p.id,
                "caster_id": player_id,
                "effect_id": card.effect_id,
                "prodigy": prodigy,
                "spell_iid": instance_id,
                "spell_base_id": base_id,
                "spell_cost": card.cost,
                "spell_school": school,
                "kwargs": dict(kwargs),
            })
            state.add_log(player_id, "play_spell", card=instance_id, prodigy=prodigy)
            return {"card": instance_id, "prodigy": prodigy, "pending_magiscudo_counter": True, "awaiting_player_id": _target_p.id}

    # Applica effetto
    result = apply_effect(card.effect_id, state, player, prodigy=prodigy, **kwargs)

    # Scarta la Magia
    state.discard_pile.append(instance_id)

    _apply_spell_post_effects(state, player, card.cost, school, base_id, instance_id, result)

    state.add_log(player_id, "play_spell", card=instance_id, prodigy=prodigy)
    return {"card": instance_id, "prodigy": prodigy, "effect": result}


# ---------------------------------------------------------------------------
# 4. Gioca Costruzione
# ---------------------------------------------------------------------------

def hand_play_error(state: GameState, player: Player, instance_id: str) -> Optional[str]:
    """Perché ora non si può giocare questa carta dalla mano, a prescindere dai
    bersagli (Mana o Maghe insufficienti, Vitalflusso senza Sorgive), o None.
    Stessi controlli di play_warrior/evolve_warrior/play_building/play_spell,
    senza consumare nulla: i client la usano per fermare la giocata prima di far
    scegliere i bersagli (public_state → play_errors)."""
    card = get_card(get_base_card_id(instance_id))
    is_ethereal = player.ethereal_card == instance_id
    mana = player.mana_remaining
    if isinstance(card, WarriorCard):
        cost = 0 if is_ethereal else card.cost
        return f"Mana insufficiente: {mana}/{cost}." if mana < cost else None
    if isinstance(card, BuildingCard):
        cost = 0 if is_ethereal else building_play_cost(player, card)
        return f"Mana insufficiente: {mana}/{cost}." if mana < cost else None
    if not isinstance(card, SpellCard):
        return None
    mages_count = len(player.mages_in_field())
    free = is_ethereal or any(
        e.get("type") == "spell_free" and e.get("school") == card.school and e.get("uses", 0) > 0
        for e in player.active_effects
    )
    cost_to_pay = 0 if free else max(0, card.cost - player.spell_cost_reductions.get(card.school, 0))
    if mages_count < cost_to_pay:
        return f"Maghe insufficienti: {mages_count} disponibili, {cost_to_pay} richieste."
    if card.id == "vitalflusso":
        prodigy = _prodigy_active(player, card.school, card.cost if is_ethereal else cost_to_pay)
        if not any(b.base_card_id == "sorgiva" and b.completed for b in player.field.village.buildings):
            if not prodigy:
                return "Non hai nessuna Sorgiva completa in campo."
            if not any(
                b.base_card_id == "sorgiva"
                for p in state.players if p.id != player.id and p.is_alive
                for b in p.field.village.buildings
            ):
                return "Non hai nessuna Sorgiva completa in campo e nessun avversario ha Sorgive."
    return None


def play_building(
    state: GameState,
    player_id: str,
    instance_id: str,
    target_warrior_iid: Optional[str] = None,
) -> dict:
    """
    Piazza una Costruzione nel Villaggio (incompleta).
    Costo: Mana pari al costo (−1 con l'Orda di Reinhold). Consuma 1 Azione
    (non se Eterea o con l'Orda di Faust).
    Cardo/Decumano si completano automaticamente (completion_cost = 0).
    Trono richiede target_warrior_iid: viene assegnato subito a un proprio Guerriero.
    """
    player = _require_current_player(state, player_id)
    is_ethereal = player.ethereal_card == instance_id
    uses_action = not is_ethereal and not _faust_free_action(player)
    if uses_action:
        _require_actions(player)
    _require_in_hand(player, instance_id)

    base_id = get_base_card_id(instance_id)
    card = get_card(base_id)
    if not isinstance(card, BuildingCard):
        raise ActionError(f"{instance_id} non è una Costruzione.")

    # Pre-validazione: trono richiede la scelta esplicita di un proprio Guerriero
    if base_id == "trono":
        if not target_warrior_iid or not any(
            w.instance_id == target_warrior_iid for w in player.all_warriors()
        ):
            raise ActionError("Devi scegliere un tuo Guerriero a cui assegnare il Trono.")

    cost = building_play_cost(player, card) if not is_ethereal else 0
    if player.mana_remaining < cost:
        raise ActionError(f"Mana insufficiente: {player.mana_remaining}/{cost}.")

    player.mana_remaining -= cost
    player.hand.remove(instance_id)
    if uses_action:
        player.actions_remaining -= 1
    player.ethereal_card = None

    b_inst = _place_building(state, player, instance_id, target_warrior_iid=target_warrior_iid)
    state.add_log(player_id, "play_building", card=instance_id, completed=b_inst.completed,
                  free_action=not is_ethereal and not uses_action)
    return {"card": instance_id, "completed": b_inst.completed}


def _place_building(
    state: GameState,
    player: Player,
    instance_id: str,
    free: bool = False,
    target_warrior_iid: Optional[str] = None,
) -> BuildingInstance:
    """Posiziona una Costruzione nel Villaggio. Se free=True salta il costo Mana."""
    base_id = get_base_card_id(instance_id)
    card = get_card(base_id)
    if not isinstance(card, BuildingCard):
        raise ActionError(f"{instance_id} non è una Costruzione.")

    if not free:
        pass  # Il costo è già stato sottratto dal chiamante

    b_inst = make_building_instance(instance_id)
    player.field.village.buildings.append(b_inst)

    # Se auto_complete (Cardo, Decumano): applica subito l'effetto completo
    if card.auto_complete:
        b_inst.completed = True
        apply_effect(card.effect_id, state, player, completed=True)
    elif base_id == "trono":
        apply_effect(card.effect_id, state, player, completed=False,
                     target_warrior_iid=target_warrior_iid, building_instance_id=instance_id)
    else:
        # Effetto base attivo (passivo, verrà applicato nei trigger appropriati)
        pass

    return b_inst


# ---------------------------------------------------------------------------
# 5. Completa Costruzione
# ---------------------------------------------------------------------------

def building_complete_error(player: Player, building_instance_id: str) -> Optional[str]:
    """Perché ora non si può completare questa Costruzione del Villaggio (Azioni
    o Mana), o None. Stessi controlli di complete_building senza consumare nulla:
    i client accendono solo le Costruzioni completabili (public_state →
    complete_errors)."""
    b_inst = next((b for b in player.field.village.buildings if b.instance_id == building_instance_id), None)
    if b_inst is None:
        return f"Costruzione {building_instance_id} non trovata nel Villaggio."
    if b_inst.completed:
        return f"Costruzione {building_instance_id} già completata."
    base_id = get_base_card_id(building_instance_id)
    card = get_card(base_id)
    if not isinstance(card, BuildingCard):
        return "Carta non valida."
    is_ethereal_complete = player.ethereal_complete == building_instance_id
    is_decumano_free = (
        base_id == "cardo"
        and any(b.base_card_id == "decumano" for b in player.field.village.buildings)
    )
    uses_action = not is_ethereal_complete and not is_decumano_free and not _joseph_free_action(player)
    if uses_action and player.actions_remaining < 1:
        return f"Azioni rimanenti insufficienti: {player.actions_remaining}."
    cost = 0 if is_ethereal_complete or is_decumano_free else building_completion_cost(player, card)
    if player.mana_remaining < cost:
        return f"Mana insufficiente per completamento: {player.mana_remaining}/{cost}."
    return None


def complete_building(
    state: GameState,
    player_id: str,
    building_instance_id: str,
) -> dict:
    """
    Completa una Costruzione nel Villaggio.
    Costo: Mana di completamento (−1 con l'Orda di Reinhold). Consuma 1 Azione
    (non con l'Orda di Joseph).
    Eccezione: Cardo con Decumano in villaggio → gratuito, senza consumare Azione.
    """
    player = _require_current_player(state, player_id)

    # Trova la costruzione prima dei check (serve per determinare se Decumano è applicabile)
    b_inst = next(
        (b for b in player.field.village.buildings if b.instance_id == building_instance_id),
        None,
    )
    if b_inst is None:
        raise ActionError(f"Costruzione {building_instance_id} non trovata nel Villaggio.")
    if b_inst.completed:
        raise ActionError(f"Costruzione {building_instance_id} già completata.")

    base_id = get_base_card_id(building_instance_id)
    card = get_card(base_id)
    if not isinstance(card, BuildingCard):
        raise ActionError("Carta non valida.")

    is_ethereal_complete = player.ethereal_complete == building_instance_id
    # Decumano in villaggio → completamento Cardo gratuito (nessuna Azione, nessun Mana)
    is_decumano_free = (
        base_id == "cardo"
        and any(b.base_card_id == "decumano" for b in player.field.village.buildings)
    )

    uses_action = not is_ethereal_complete and not is_decumano_free and not _joseph_free_action(player)
    if uses_action:
        _require_actions(player)

    cost = 0 if is_ethereal_complete or is_decumano_free else building_completion_cost(player, card)
    if player.mana_remaining < cost:
        raise ActionError(f"Mana insufficiente per completamento: {player.mana_remaining}/{cost}.")

    player.mana_remaining -= cost
    if uses_action:
        player.actions_remaining -= 1
    player.ethereal_complete = None
    b_inst.completed = True

    if base_id == "trono":
        apply_effect(card.effect_id, state, player, completed=True,
                     target_warrior_iid=b_inst.assigned_warrior, building_instance_id=building_instance_id)

    # Fucina completata mid-turno: concede subito l'azione aggiuntiva
    if base_id == "fucina":
        player.actions_remaining += 1

    state.add_log(player_id, "complete_building", card=building_instance_id, mana_spent=cost,
                  decumano_free=is_decumano_free,
                  free_action=not uses_action and not is_ethereal_complete and not is_decumano_free)
    return {"card": building_instance_id, "mana_spent": cost, "decumano_free": is_decumano_free}


# ---------------------------------------------------------------------------
# 6. Aggiungi Muri (fino a 3 con una singola azione)
# ---------------------------------------------------------------------------

def add_wall(
    state: GameState,
    player_id: str,
    walls: list,  # [{"instance_id": str, "bastion": "left"|"right"}, ...]  1–3 elementi
) -> dict:
    """
    Converte fino a 3 carte dalla mano in Muri, distribuibili tra i due Bastioni
    in qualsiasi combinazione. Consuma 1 Azione. Nessun costo Mana.
    I Muri si possono posare anche a più riprese: finché non si fa altro, quelli
    successivi rientrano nella stessa Azione fino a 3 (open_wall_slots).
    """
    player = _require_current_player(state, player_id)
    open_slots = open_wall_slots(state, player)
    if len(walls or []) > open_slots:
        _require_actions(player)

    if not walls or len(walls) > 3:
        raise ActionError("Devi specificare da 1 a 3 carte da convertire in Muro.")

    for entry in walls:
        if entry.get("bastion") not in ("left", "right"):
            raise ActionError(f"Lato Bastione non valido: {entry.get('bastion')}.")
        _require_in_hand(player, entry["instance_id"])

    # Verifica che non ci siano duplicati
    ids = [e["instance_id"] for e in walls]
    if len(ids) != len(set(ids)):
        raise ActionError("Non puoi usare la stessa carta due volte.")

    if len(walls) > open_slots:
        player.actions_remaining -= 1
        open_slots = 3

    placed = []
    for entry in walls:
        iid = entry["instance_id"]
        side = entry["bastion"]
        player.hand.remove(iid)
        wall = make_wall_instance(iid)
        if side == "left":
            player.field.bastion_left.walls.append(wall)
        else:
            player.field.bastion_right.walls.append(wall)
        placed.append({"card": iid, "bastion": side})

    state.add_log(player_id, "add_wall", walls=placed)
    player.wall_slots = open_slots - len(walls)
    player.wall_slots_mark = len(state.log)
    return {"walls": placed}


def open_wall_slots(state: GameState, player: Player) -> int:
    """Muri che si possono ancora aggiungere senza Azione: quelli rimasti
    dell'ultima Azione «aggiungi Muri», se da allora non è successo altro."""
    if state.phase != "action" or state.current_player.id != player.id:
        return 0
    return player.wall_slots if player.wall_slots_mark == len(state.log) else 0


# ---------------------------------------------------------------------------
# 7. Riposiziona Guerrieri
# ---------------------------------------------------------------------------

def reposition_warrior(
    state: GameState,
    player_id: str,
    warrior_instance_id: str,
    destination: str,  # "vanguard" | "bastion_left" | "bastion_right"
) -> dict:
    """
    Sposta un Guerriero tra Avanscoperta e Bastioni.
    Disponibile nella fase 'reposition', senza costo.
    """

    player = _require_current_player(state, player_id)
    if destination not in ("vanguard", "bastion_left", "bastion_right"):
        raise ActionError(f"Destinazione non valida: {destination}.")

    # Trova il guerriero
    warrior = None
    source_region = None
    for region_name, region_list in _warrior_regions(player):
        for w in region_list:
            if w.instance_id == warrior_instance_id:
                warrior = w
                source_region = region_name
                break
        if warrior:
            break

    if warrior is None:
        raise ActionError(f"Guerriero {warrior_instance_id} non trovato in campo.")
    if source_region == destination:
        raise ActionError("Il guerriero è già nella destinazione.")

    # Rimuovi dalla sorgente
    _get_region(player, source_region).remove(warrior)
    # Aggiungi alla destinazione
    _get_region(player, destination).append(warrior)

    # Disattiva l'Orda se il movimento l'ha rotta
    player.deactivate_broken_horde(warrior, source_region)

    state.add_log(player_id, "reposition", warrior=warrior_instance_id,
                  from_region=source_region, to_region=destination)
    return {"warrior": warrior_instance_id, "from": source_region, "to": destination}



def _get_region(player: Player, region: str):
    if region == "vanguard":
        return player.field.vanguard
    elif region == "bastion_left":
        return player.field.bastion_left.warriors
    elif region == "bastion_right":
        return player.field.bastion_right.warriors
    raise ActionError(f"Regione non valida: {region}")


# ---------------------------------------------------------------------------
# 8. Attiva Orda
# ---------------------------------------------------------------------------

def activate_horde(
    state: GameState,
    player_id: str,
    horde_card_id: str,  # base_card_id della carta al centro dell'Orda
    warrior_instance_id: Optional[str] = None,
    zone: Optional[str] = None,  # zona specifica; auto-rilevata se assente
    **kwargs: Any,
) -> dict:
    """
    Attiva un effetto Orda per una specifica zona+specie.
    Un'Orda attivata resta attiva finché non si divide (riposizionamento/scarto) o
    finché il giocatore non sceglie un'altra carta della stessa Orda: in tal caso
    l'effetto precedente viene prima disattivato.
    """

    player = _require_current_player(state, player_id)

    card = get_card(horde_card_id)
    if not isinstance(card, WarriorCard):
        raise ActionError(f"{horde_card_id} non è un Guerriero.")

    species = card.species
    horde_effect_id = card.horde_effect_id
    if not horde_effect_id:
        raise ActionError(f"La carta {horde_card_id} non ha effetto Orda.")

    # Un Guerriero con Trono completo assegnato ha l'effetto Orda già sempre attivo:
    # non va riattivato manualmente.
    if warrior_instance_id and player.has_active_trono(warrior_instance_id):
        raise ActionError(
            "Questo Guerriero ha già l'effetto Orda sempre attivo grazie al Trono: "
            "non serve (e non si può) attivarlo manualmente."
        )

    # Trova le Orde valide per questa specie che includono questa carta
    all_hordes = player.check_horde_with_zones()
    candidates = [
        h for h in all_hordes
        if h["species"] == species
        and any(w.base_card_id == horde_card_id for w in h["warriors"])
    ]
    if not candidates:
        raise ActionError(f"Nessuna Orda disponibile per la specie {species} con la carta {horde_card_id}.")

    # Scegli la zona specificata o la prima disponibile
    if zone and any(h["zone"] == zone for h in candidates):
        horde = next(h for h in candidates if h["zone"] == zone)
    else:
        horde = candidates[0]

    horde_zone = horde["zone"]
    horde_key = f"{horde_zone}:{species}"

    if horde_key in player.hordes_activated_this_turn:
        currently_active = next(
            (w for w in horde["warriors"]
             if w.horde_active and not player.has_active_trono(w.instance_id)),
            None,
        )
        if currently_active and currently_active.base_card_id == horde_card_id:
            raise ActionError("Questo effetto Orda è già attivo per questo gruppo.")
        # Scelta di un'altra carta per lo stesso gruppo: disattiva l'effetto corrente
        # prima di attivare quello nuovo.
        player.deactivate_horde_for_switch(horde_zone, species)

    # La carta al centro dell'Orda è il Guerriero scelto, non ogni copia della
    # stessa carta: con due Patrizio nell'Orda il fulmine (e l'effetto, es.
    # "Questa carta ottiene +2 GIT") va solo a quello selezionato. Senza
    # istanza indicata si prende la prima copia della carta nell'Orda.
    # Un Guerriero col Trono ha già l'effetto attivo e non si somma: non può essere scelto.
    chosen = next((w for w in horde["warriors"]
                   if w.instance_id == warrior_instance_id and w.base_card_id == horde_card_id), None) \
        or next((w for w in horde["warriors"]
                 if w.base_card_id == horde_card_id and not player.has_active_trono(w.instance_id)), None)
    if chosen is None:
        raise ActionError("L'effetto Orda di questa carta è già sempre attivo grazie al Trono.")

    # Segna visivamente la carta al centro dell'Orda (solo nella zona attivata).
    # I Guerrieri con Trono sempre attivo mantengono il proprio fulmine invariato.
    for w in horde["warriors"]:
        if player.has_active_trono(w.instance_id):
            continue
        w.horde_active = (w.instance_id == chosen.instance_id)

    # Snapshot per taggare i nuovi effetti con horde_key (usato da deactivate_broken_horde)
    before = {id(e) for e in player.active_effects}

    result = apply_effect(horde_effect_id, state, player,
                          warrior_iid=chosen.instance_id, **kwargs)

    for eff in player.active_effects:
        if id(eff) not in before:
            eff["from_horde_key"] = horde_key

    player.hordes_activated_this_turn.append(horde_key)
    state.add_log(player_id, "activate_horde", species=species, zone=horde_zone,
                  horde_card=horde_card_id, effect=horde_effect_id, result=result)
    return {"species": species, "zone": horde_zone, "horde_card": horde_card_id, "effect": result}


# ---------------------------------------------------------------------------
# Arena: effetto attivabile (non consuma Azione)
# ---------------------------------------------------------------------------

def arena_activate(
    state: GameState,
    player_id: str,
    building_instance_id: str,
    own_warrior_iid: str,
    target_warrior_iid: str,
    target_player_id: str,
) -> dict:
    """
    Attiva l'Arena: scarta un tuo Guerriero e uno avversario con almeno una Caratteristica inferiore.
    Non consuma Azione. Usabile una sola volta per turno per Arena.
    """
    player = _require_current_player(state, player_id)
    if state.phase not in ("action", "schieramento"):
        raise ActionError("L'Arena si può usare solo prima della Battaglia.")

    arena = next(
        (b for b in player.field.village.buildings
         if b.instance_id == building_instance_id and b.base_card_id == "arena"),
        None,
    )
    if arena is None:
        raise ActionError("Arena non trovata nel Villaggio.")

    already_used = any(
        e.get("type") == "arena_used" and e.get("building_instance_id") == building_instance_id
        for e in player.active_effects
    )
    if already_used:
        raise ActionError("Arena già usata questo turno.")

    from engine.effects import apply_effect
    result = apply_effect(
        "arena_effect",
        state,
        player,
        completed=arena.completed,
        own_warrior_iid=own_warrior_iid,
        target_warrior_iid=target_warrior_iid,
        target_player_id=target_player_id,
    )

    if "error" in result:
        raise ActionError(result["error"])

    player.active_effects.append({
        "type": "arena_used",
        "building_instance_id": building_instance_id,
        "expires": "end_of_turn",
    })

    state.add_log(player_id, "arena_activate", **result)
    return result


# ---------------------------------------------------------------------------
# Effetti Orda a pulsante: Decimo e Giulio (non consumano Azioni)
# ---------------------------------------------------------------------------

def _horde_button_error(state: GameState, player: Player, effect_id: str) -> Optional[str]:
    """Perché ora l'effetto Orda a pulsante non si può usare (None se si può).
    Solo in fase Azioni: nello Schieramento l'Orda può cambiare effetto, e dallo
    stesso gruppo se ne userebbero due in un turno. Ogni Orda attiva con questo
    effetto concede un uso per turno."""
    if state.winner_id or state.current_player.id != player.id:
        return "Non è il tuo turno."
    if state.phase != "action":
        return "Puoi usare questo effetto solo prima dello Schieramento."
    active = sum(
        1 for w in player.all_warriors()
        if w.horde_active and getattr(get_card(w.base_card_id), "horde_effect_id", None) == effect_id
    )
    if not active:
        return "Quest'Orda non è attiva."
    used = sum(1 for e in player.active_effects if e.get("type") == f"{effect_id}_used")
    if used >= active:
        return "Hai già usato questo effetto in questo turno."
    return None


def _mark_horde_button_used(player: Player, effect_id: str) -> None:
    player.active_effects.append({"type": f"{effect_id}_used", "expires": "end_of_turn"})


def decimo_take_error(state: GameState, player: Player) -> Optional[str]:
    """Perché ora il giocatore non può prendere un Fossato (None se può)."""
    error = _horde_button_error(state, player, "decimo_horde")
    if error:
        return error
    if not any(b.base_card_id == "fossato" for p in state.players for b in p.field.village.buildings):
        return "Non ci sono Fossati in gioco."
    return None


def giulio_search_error(state: GameState, player: Player) -> Optional[str]:
    """Perché ora il giocatore non può cercare Giulio II (None se può). Si può
    anche se nel mazzo non ce ne sono: chi gioca non lo sa finché non guarda."""
    return _horde_button_error(state, player, "giulio_horde")


def giulio_search(state: GameState, player_id: str) -> dict:
    """Apre la ricerca di Giulio II nel mazzo: l'uso è consumato anche se poi il
    giocatore esce senza prendere nulla."""
    player = _require_current_player(state, player_id)
    error = giulio_search_error(state, player)
    if error:
        raise ActionError(error)
    _mark_horde_button_used(player, "giulio_horde")
    state.pending_search = {
        "player_id": player.id,
        "context": "giulio_horde",
        "condition": {"type": "base_card_id", "value": "giulio_ii"},
    }
    state.recent_events.append({
        "type": "search", "card": "giulio",
        "player_id": player.id, "search_pending": True,
    })
    state.add_log(player_id, "giulio_search")
    return {"search_pending": True}


def decimo_take_fossato(
    state: GameState,
    player_id: str,
    building_instance_id: str,
    target_player_id: str,
    bastion: str,
) -> dict:
    """Sposta un Fossato di un giocatore qualsiasi (anche tuo) nei tuoi Muri."""
    player = _require_current_player(state, player_id)
    error = decimo_take_error(state, player)
    if error:
        raise ActionError(error)
    if bastion not in ("left", "right"):
        raise ActionError(f"Bastione non valido: {bastion}.")

    target = state.get_player(target_player_id)
    if target is None:
        raise ActionError("Giocatore bersaglio non trovato.")
    fossato = next(
        (b for b in target.field.village.buildings
         if b.instance_id == building_instance_id and b.base_card_id == "fossato"),
        None,
    )
    if fossato is None:
        raise ActionError("Fossato non trovato nel Villaggio.")

    target.field.village.buildings.remove(fossato)
    dest = player.field.bastion_left if bastion == "left" else player.field.bastion_right
    dest.walls.append(make_wall_instance(fossato.instance_id))
    _mark_horde_button_used(player, "decimo_horde")

    state.add_log(player_id, "decimo_take_fossato", building=fossato.instance_id,
                  from_player=target_player_id, bastion=bastion)
    return {"building": fossato.instance_id, "from_player": target_player_id, "bastion": bastion}


# ---------------------------------------------------------------------------
# Helper per effetti che piazzano costruzioni gratis
# ---------------------------------------------------------------------------

def place_building_free(state: GameState, player: Player, instance_id: str) -> BuildingInstance:
    """Piazza una Costruzione senza costo Mana (usato da Cercapersone + Prodigio)."""
    return _place_building(state, player, instance_id, free=True)


# ---------------------------------------------------------------------------
# 9. Recast Magia (Orda Evelyn)
# ---------------------------------------------------------------------------

def recast_spell(
    state: GameState,
    player_id: str,
    base_card_id: str,
    **kwargs: Any,
) -> dict:
    """
    Rigioca una Magia per la seconda volta (Orda Evelyn).
    Nessun costo Azione o Maghe — l'effetto viene applicato con nuovi parametri di targeting.
    """
    player = _require_current_player(state, player_id)

    pending = state.pending_interactions[0] if state.pending_interactions else None
    if not pending or pending.get("type") != "evelyn_recast" or pending.get("player_id") != player_id:
        raise ActionError("Nessuna ripetizione Evelyn in attesa.")
    if pending.get("base_card_id") != base_card_id:
        raise ActionError("La Magia da rigiocare non corrisponde a quella in attesa.")

    card = get_card(base_card_id)
    if not isinstance(card, SpellCard):
        raise ActionError(f"{base_card_id} non è una Magia.")

    # Il giocatore può rinunciare alla seconda giocata (es. non ci sono più bersagli validi)
    if kwargs.pop("skip", False):
        state.pending_interactions.pop(0)
        state.add_log(player_id, "recast_spell_skipped", card=base_card_id)
        return {"card": base_card_id, "skipped": True}

    state.pending_interactions.pop(0)

    # Prodigio: stessa logica della prima giocata
    prodigy = _prodigy_active(player, card.school, card.cost)

    result = apply_effect(card.effect_id, state, player, prodigy=prodigy, **kwargs)

    state.add_log(player_id, "recast_spell", card=base_card_id, prodigy=prodigy)
    return {"card": base_card_id, "prodigy": prodigy, "effect": result, "recast": True}


# ---------------------------------------------------------------------------
# 10. Scarta Costruzione (Orda Eracle)
# ---------------------------------------------------------------------------

def eracle_destroy(
    state: GameState,
    player_id: str,
    building_instance_id: str,
    target_player_id: str,
) -> dict:
    """
    Scarta una Costruzione avversaria dopo una vittoria in battaglia (Orda Eracle).
    Consuma la scelta aperta da quella Battaglia, non l'effetto Orda, che resta
    attivo finché l'Orda regge.
    """
    player = _require_current_player(state, player_id)

    eracle_eff = next(
        (e for e in player.active_effects
         if e.get("type") == "eracle_destroy_building"
         and e.get("pending_defender") == target_player_id),
        None,
    )
    if eracle_eff is None:
        raise ActionError("Nessuna Costruzione da scartare con l'Orda di Eracle.")

    target = state.get_player(target_player_id)
    if target is None:
        raise ActionError("Giocatore bersaglio non trovato.")

    b = next(
        (b for b in target.field.village.buildings if b.instance_id == building_instance_id),
        None,
    )
    if b is None:
        raise ActionError("Costruzione non trovata nel Villaggio avversario.")

    _unassign_building(target, b)
    target.field.village.buildings.remove(b)
    state.discard_pile.append(b.instance_id)
    eracle_eff.pop("pending_defender", None)

    state.add_log(player_id, "eracle_destroy",
                  building=building_instance_id, from_player=target_player_id)
    return {"destroyed": building_instance_id, "from_player": target_player_id}


