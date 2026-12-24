"""
Modelli Pydantic per Barbacane.
Rappresentano carte, istanze, giocatori e stato di gioco.
"""

from __future__ import annotations
from typing import Dict, List, Optional, Any
from pydantic import BaseModel, Field, computed_field, model_validator


# ---------------------------------------------------------------------------
# Modelli carte (definizioni statiche dal JSON)
# ---------------------------------------------------------------------------

class WarriorCard(BaseModel):
    id: str
    name: str
    type: str = "warrior"
    subtype: str  # "recruit" | "hero"
    species: str  # "elfo" | "nano" | "maga" | "umano"
    school: Optional[str] = None  # "anatema" | "sortilegio" | "incantesimo" | null
    cost: int
    cost_type: str = "mana"
    att: int
    git: int
    dif: int
    horde_effect: Optional[str] = None
    horde_effect_id: Optional[str] = None
    evolves_from: Optional[str] = None
    evolves_into: Optional[str] = None
    copies: int


class SpellCard(BaseModel):
    id: str
    name: str
    type: str = "spell"
    subtype: str  # "anatema" | "sortilegio" | "incantesimo"
    school: str
    cost: int
    cost_type: str = "maga"
    base_effect: str
    prodigy_effect: str
    prodigy_is_additive: bool
    effect_id: str
    copies: int


class BuildingCard(BaseModel):
    id: str
    name: str
    type: str = "building"
    cost: int
    cost_type: str = "mana"
    completion_cost: int
    base_effect: str
    complete_effect: str
    complete_is_additive: bool = False
    effect_id: str
    auto_complete: bool = False  # Cardo, Decumano
    copies: int


# ---------------------------------------------------------------------------
# Istanze di carte (oggetti in gioco con ID univoco)
# ---------------------------------------------------------------------------

class WallInstance(BaseModel):
    """Un Muro: una carta a faccia in giù in un Bastione."""
    instance_id: str  # ID univoco del muro
    base_card_id: str  # carta usata come muro
    durability: int = 1  # normalmente 1; Plasmattone crea muri da 2


class WarriorInstance(BaseModel):
    """Un Guerriero in campo."""
    instance_id: str
    base_card_id: str
    evolved_from: Optional[str] = None  # instance_id della recluta
    assigned_cards: List[str] = Field(default_factory=list)  # instance_ids (es. Trono)
    horde_active: bool = False  # questa carta è quella "segnalata" nell'Orda
    temp_modifiers: Dict[str, int] = Field(default_factory=dict)  # {"att": +2, "dif": +1, ...}

    def effective_att(self) -> int:
        from engine.cards import CARD_REGISTRY
        base = CARD_REGISTRY[self.base_card_id].att
        return base + self.temp_modifiers.get("att", 0)

    def effective_git(self) -> int:
        from engine.cards import CARD_REGISTRY
        base = CARD_REGISTRY[self.base_card_id].git
        return base + self.temp_modifiers.get("git", 0)

    def effective_dif(self) -> int:
        from engine.cards import CARD_REGISTRY
        base = CARD_REGISTRY[self.base_card_id].dif
        return base + self.temp_modifiers.get("dif", 0)


class BuildingInstance(BaseModel):
    """Una Costruzione nel Villaggio."""
    instance_id: str
    base_card_id: str
    completed: bool = False
    assigned_warrior: Optional[str] = None  # per Trono


# ---------------------------------------------------------------------------
# Regioni del campo
# ---------------------------------------------------------------------------

class Bastion(BaseModel):
    """Bastione sinistro o destro."""
    walls: List[WallInstance] = Field(default_factory=list)
    warriors: List[WarriorInstance] = Field(default_factory=list)
    dif_bonus: int = 0  # bonus temporaneo DIF (da Saracinesca, Equipotenza, ecc.)


class Village(BaseModel):
    """Villaggio: contiene le Costruzioni."""
    buildings: List[BuildingInstance] = Field(default_factory=list)


class PlayerField(BaseModel):
    """Campo di gioco di un giocatore."""
    vanguard: List[WarriorInstance] = Field(default_factory=list)   # Avanscoperta
    bastion_left: Bastion = Field(default_factory=Bastion)
    bastion_right: Bastion = Field(default_factory=Bastion)
    village: Village = Field(default_factory=Village)


# ---------------------------------------------------------------------------
# Giocatore
# ---------------------------------------------------------------------------

class Player(BaseModel):
    id: str
    name: str
    life_cards: List[str] = Field(default_factory=list)  # instance_ids delle carte-vita
    mana: int = 0
    mana_remaining: int = 0
    actions_remaining: int = 2
    # Muri posati uno alla volta: l'Azione «aggiungi Muri» resta aperta per altri
    # wall_slots Muri finché il log è lungo wall_slots_mark (nient'altro nel mezzo)
    wall_slots: int = 0
    wall_slots_mark: int = -1
    hand: List[str] = Field(default_factory=list)  # instance_ids
    field: PlayerField = Field(default_factory=PlayerField)
    active_effects: List[Dict[str, Any]] = Field(default_factory=list)
    skip_mana_next_turn: bool = False  # Dazipazzi
    extra_battles: int = 0  # Eracles horde
    spell_cost_reductions: Dict[str, int] = Field(default_factory=dict)  # school -> reduction
    # "{zone}:{species}" keys delle Orde con un effetto attualmente attivo. Nonostante
    # il nome, NON viene azzerato a ogni turno: un'Orda resta attiva finché non si
    # divide (deactivate_broken_horde) o il giocatore ne sceglie un'altra per lo
    # stesso gruppo (deactivate_horde_for_switch).
    hordes_activated_this_turn: List[str] = Field(default_factory=list)
    turns_completed: int = 0
    ethereal_card: Optional[str] = None      # instance_id della carta eterea (costo 0, azione 0)
    ethereal_complete: Optional[str] = None  # instance_id costruzione completabile gratis senza azione (Velocemento prodigio)
    pending_velocemento_buildings: List[str] = Field(default_factory=list)  # iids Costruzioni tra cui scegliere dopo Velocemento
    pending_velocemento_prodigy: bool = False  # se True, resolve_velocemento imposterà anche ethereal_complete
    # Solo con i mazzi personali (GameState.personal_decks): mazzo e scarti propri
    deck: List[str] = Field(default_factory=list)
    discard_pile: List[str] = Field(default_factory=list)

    @computed_field
    @property
    def lives(self) -> int:
        return len(self.life_cards)

    @property
    def is_alive(self) -> bool:
        return bool(self.life_cards)

    def all_warriors(self) -> List[WarriorInstance]:
        """Tutti i Guerrieri del giocatore: Avanscoperta + entrambi i Bastioni."""
        return (
            list(self.field.vanguard)
            + list(self.field.bastion_left.warriors)
            + list(self.field.bastion_right.warriors)
        )

    def mages_in_field(self) -> List[WarriorInstance]:
        """Tutte le Maghe in campo (species == 'maga')."""
        from engine.cards import CARD_REGISTRY
        return [
            w for w in self.all_warriors()
            if CARD_REGISTRY[w.base_card_id].species == "maga"
        ]

    def mages_by_school(self) -> Dict[str, int]:
        """Conteggio Maghe per scuola."""
        from engine.cards import CARD_REGISTRY
        counts: Dict[str, int] = {}
        for w in self.mages_in_field():
            school = CARD_REGISTRY[w.base_card_id].school or ""
            counts[school] = counts.get(school, 0) + 1
        return counts

    def has_active_trono(self, warrior_iid: str) -> bool:
        """True se il Guerriero ha un Trono completo assegnato: il suo effetto
        Orda è già sempre attivo, quindi non va riproposto per l'attivazione manuale."""
        return any(
            b.base_card_id == "trono" and b.completed and b.assigned_warrior == warrior_iid
            for b in self.field.village.buildings
        )

    def drop_stat_bonus(self, eff: Dict[str, Any], gone: Optional["WarriorInstance"] = None) -> None:
        """Toglie dal Guerriero le Caratteristiche date da un effetto
        `horde_stat_bonus`. Va chiamata ogni volta che uno di questi effetti
        esce da active_effects: il bonus vive in temp_modifiers e, se resta lì
        senza il suo effetto, diventa permanente e si somma alla riattivazione.
        `gone`: Guerriero appena uscito dalla zona (o dal campo)."""
        iid = eff.get("warrior_iid")
        pool = self.all_warriors()
        if gone is not None:
            pool.append(gone)
        for w in pool:
            if w.instance_id == iid:
                for stat in ("att", "git", "dif"):
                    bonus = eff.get(stat, 0)
                    if bonus:
                        left = w.temp_modifiers.get(stat, 0) - bonus
                        if left:
                            w.temp_modifiers[stat] = left
                        else:
                            w.temp_modifiers.pop(stat, None)
                break

    def horde_stat_bonuses(self, warrior_iid: str) -> Dict[str, int]:
        """Somma dei bonus `horde_stat_bonus` attivi su un Guerriero."""
        total: Dict[str, int] = {}
        for eff in self.active_effects:
            if eff.get("type") == "horde_stat_bonus" and eff.get("warrior_iid") == warrior_iid:
                for stat in ("att", "git", "dif"):
                    if eff.get(stat, 0):
                        total[stat] = total.get(stat, 0) + eff[stat]
        return total

    def clear_trono_horde_effects(self, warrior_iid: str) -> None:
        """Rimuove gli effetti Orda generati dal Trono per questo Guerriero
        (taggati `trono_warrior`), togliendo anche i bonus stat dal Guerriero."""
        for eff in [e for e in self.active_effects if e.get("trono_warrior") == warrior_iid]:
            if eff.get("type") == "horde_stat_bonus":
                self.drop_stat_bonus(eff)
            self.active_effects.remove(eff)

    def release_trono(self, warrior_iid: Optional[str], leaving_trono_iid: Optional[str] = None) -> None:
        """Il Trono `leaving_trono_iid` assegnato a `warrior_iid` lascia il campo:
        l'effetto Orda sempre attivo finisce, a meno che il Guerriero non abbia
        un altro Trono completo (l'effetto è attivo o no, non si somma). Il
        fulmine si spegne (un Guerriero con Trono non può essere la carta scelta
        di un'Orda normale, vedi activate_horde)."""
        if not warrior_iid:
            return
        if any(
            b.base_card_id == "trono" and b.completed and b.assigned_warrior == warrior_iid
            and b.instance_id != leaving_trono_iid
            for b in self.field.village.buildings
        ):
            return
        self.clear_trono_horde_effects(warrior_iid)
        for w in self.all_warriors():
            if w.instance_id == warrior_iid:
                w.horde_active = False
                break

    def yield_horde_to_trono(self, warrior: "WarriorInstance") -> None:
        """`warrior` era la carta scelta della sua Orda e ora un Trono ne rende
        sempre attivo l'effetto: l'effetto dell'Orda si toglie, perché un effetto
        Orda è attivo o no e non si somma. L'Orda resta libera di attivare
        l'effetto di un altro Guerriero."""
        from engine.cards import CARD_REGISTRY
        zone_map = {
            "vanguard": self.field.vanguard,
            "bastion_left": self.field.bastion_left.warriors,
            "bastion_right": self.field.bastion_right.warriors,
        }
        zone = next((z for z, ws in zone_map.items() if warrior in ws), None)
        if zone is None:
            return
        horde_key = f"{zone}:{CARD_REGISTRY[warrior.base_card_id].species}"
        if horde_key not in self.hordes_activated_this_turn:
            return
        self.hordes_activated_this_turn.remove(horde_key)
        for eff in [e for e in self.active_effects if e.get("from_horde_key") == horde_key]:
            if eff.get("type") == "horde_stat_bonus":
                self.drop_stat_bonus(eff)
            self.active_effects.remove(eff)

    def retag_trono_effects(self, old_iid: str, new_iid: str) -> None:
        """Il Guerriero col Trono cambia istanza (evoluzione o Eroe scartato che
        lascia la Recluta): gli effetti del Trono seguono il nuovo Guerriero."""
        for eff in self.active_effects:
            if eff.get("trono_warrior") == old_iid:
                eff["trono_warrior"] = new_iid
                if eff.get("warrior_iid") == old_iid:
                    eff["warrior_iid"] = new_iid

    def check_horde_with_zones(self) -> List[Dict]:
        """Ritorna le Orde attive per zona: [{zone, species, warriors}].
        Un'Orda richiede almeno 3 Guerrieri della stessa Specie nella STESSA Zona."""
        from engine.cards import CARD_REGISTRY
        hordes = []
        zone_map = {
            "vanguard": self.field.vanguard,
            "bastion_left": self.field.bastion_left.warriors,
            "bastion_right": self.field.bastion_right.warriors,
        }
        for zone_name, zone_warriors in zone_map.items():
            by_species: Dict[str, List[WarriorInstance]] = {}
            for w in zone_warriors:
                sp = CARD_REGISTRY[w.base_card_id].species
                by_species.setdefault(sp, []).append(w)
            for sp, ws in by_species.items():
                if len(ws) >= 3:
                    hordes.append({"zone": zone_name, "species": sp, "warriors": ws})
        return hordes

    def check_horde(self) -> Dict[str, List[WarriorInstance]]:
        """
        Ritorna le Orde attive: {species: [warriors]} dove i guerrieri
        sono almeno 3 della stessa Specie nella STESSA Zona.
        """
        result: Dict[str, List[WarriorInstance]] = {}
        for h in self.check_horde_with_zones():
            sp = h["species"]
            if sp not in result:
                result[sp] = h["warriors"]
        return result

    def _deactivate_horde_effects(
        self,
        horde_key: str,
        species: str,
        zone_warriors: List["WarriorInstance"],
        removed_warrior: Optional["WarriorInstance"] = None,
    ) -> None:
        """
        Rimuove l'effetto Orda attivo per `horde_key`: flag `horde_active`, bonus stat
        e ogni altro effetto taggato `from_horde_key`. I Guerrieri con Trono sempre
        attivo restano invariati. `removed_warrior` è il Guerriero appena uscito dalla
        zona (se la disattivazione è dovuta a una divisione), altrimenti None.
        """
        from engine.cards import CARD_REGISTRY, WarriorCard
        self.hordes_activated_this_turn.remove(horde_key)
        for w in zone_warriors:
            c = CARD_REGISTRY.get(w.base_card_id)
            if isinstance(c, WarriorCard) and c.species == species and not self.has_active_trono(w.instance_id):
                w.horde_active = False
        if removed_warrior is not None and not self.has_active_trono(removed_warrior.instance_id):
            removed_warrior.horde_active = False

        # Rimuovi gli effetti di questa Orda (taggati `from_horde_key`: bonus alle
        # Caratteristiche, reinhold_discount, araminta_return...). Il bonus si toglie
        # anche al Guerriero appena uscito: resta in campo, altrove, e senza questo
        # se lo terrebbe per sempre. Gli effetti dei Troni non hanno questo tag.
        for eff in [e for e in self.active_effects if e.get("from_horde_key") == horde_key]:
            if eff.get("type") == "horde_stat_bonus":
                self.drop_stat_bonus(eff, removed_warrior)
            self.active_effects.remove(eff)

    def deactivate_broken_horde(self, warrior: "WarriorInstance", source_region: str) -> bool:
        """
        Da chiamare DOPO aver rimosso `warrior` da `source_region`.
        Se l'orda di quella zona era attiva e ora è rotta (<3 della stessa specie),
        o se `warrior` ne era la carta scelta, disattiva i flag e gli effetti.
        Ritorna True se un'orda è stata disattivata.
        """
        from engine.cards import CARD_REGISTRY, WarriorCard
        card = CARD_REGISTRY.get(warrior.base_card_id)
        if not isinstance(card, WarriorCard):
            return False
        species = card.species
        horde_key = f"{source_region}:{species}"
        if horde_key not in self.hordes_activated_this_turn:
            return False

        zone_map = {
            "vanguard": self.field.vanguard,
            "bastion_left": self.field.bastion_left.warriors,
            "bastion_right": self.field.bastion_right.warriors,
        }
        source_list = zone_map.get(source_region, [])
        same_species_remaining = sum(
            1 for w in source_list
            if isinstance(CARD_REGISTRY.get(w.base_card_id), WarriorCard)
            and CARD_REGISTRY[w.base_card_id].species == species
        )
        if same_species_remaining >= 3:
            # Il gruppo regge, ma se a uscire è la carta scelta il suo effetto
            # finisce con lei (l'Orda resta libera di attivarne un altro).
            if not warrior.horde_active or self.has_active_trono(warrior.instance_id):
                return False

        self._deactivate_horde_effects(horde_key, species, source_list, removed_warrior=warrior)
        return True

    def deactivate_horde_for_switch(self, zone: str, species: str) -> None:
        """
        Disattiva l'effetto Orda attualmente attivo per zone+species senza che il
        gruppo si sia diviso, in vista dell'attivazione di un altro effetto Orda
        per lo stesso gruppo (il gruppo resta formato, cambia solo la carta scelta).
        """
        horde_key = f"{zone}:{species}"
        if horde_key not in self.hordes_activated_this_turn:
            return
        zone_map = {
            "vanguard": self.field.vanguard,
            "bastion_left": self.field.bastion_left.warriors,
            "bastion_right": self.field.bastion_right.warriors,
        }
        zone_warriors = zone_map.get(zone, [])
        self._deactivate_horde_effects(horde_key, species, zone_warriors)


# ---------------------------------------------------------------------------
# Log azione
# ---------------------------------------------------------------------------

class ActionLog(BaseModel):
    turn: int
    player_id: str
    action: str
    detail: Dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# Stato di Gioco
# ---------------------------------------------------------------------------

# Mazzi personali: il numero di copia di un instance id dice di chi è la carta
# ("patrizio_1002" è del giocatore al posto 1), così torna sempre nei suoi scarti.
OWNER_SPAN = 1000


class GameState(BaseModel):
    game_id: str
    turn: int = 1
    current_player_index: int = 0
    first_player_index: int = 0
    phase: str = "action"  # action | schieramento | battaglia | end
    players: List[Player]
    # Mazzo e scarti comuni. Si passa sempre da deck_of / discards_of / discard,
    # che con i mazzi personali usano invece quelli dei giocatori.
    deck: List[str] = Field(default_factory=list)     # instance_ids nel mazzo
    discard_pile: List[str] = Field(default_factory=list)
    personal_decks: bool = False
    # Mazzi personali: player_id -> {"name", "cards": {base_card_id: copie}} (per la rivincita)
    deck_lists: Dict[str, Dict[str, Any]] = Field(default_factory=dict)
    # Partita della campagna: {"profile_id", "stage_id", "reward"} (engine/campaign.py)
    campaign: Optional[Dict[str, Any]] = None
    log: List[ActionLog] = Field(default_factory=list)
    winner_id: Optional[str] = None
    battle_done_this_turn: bool = False
    battles_remaining: int = 1  # default 1 per turno, può aumentare
    recent_events: List[Dict[str, Any]] = Field(default_factory=list)  # tiri di dado, ecc.; cleared each action
    pending_search: Optional[Dict[str, Any]] = None  # set when a cerca effect awaits player choice
    pending_interactions: List[Dict[str, Any]] = Field(default_factory=list)  # queue of building interactions awaiting player choice
    turn_timer: int = 0  # secondi per turno; 0 = disattivato (default)
    tutorial: Optional[Dict[str, Any]] = None  # {"tutorial_id": str, "step_index": int, "completed": bool}
    bot_player_ids: List[str] = Field(default_factory=list)  # giocatori controllati dai Bot (partita di pratica)
    bot_difficulty: str = "normal"  # "easy" | "normal" | "hard", uguale per tutti i Bot
    mode: Optional[str] = None  # "lobby" | "practice" | "campaign" | "tutorial" (None: partite salvate prima del campo)

    # Cronaca della partita (engine/chronicle.py): frasi già pronte per i client,
    # costruite da `log` e `recent_events`. `chronicle_cursor` è la prima voce di
    # `log` non ancora raccontata (-1: cronaca mai avviata, es. partite vecchie).
    chronicle: List[Dict[str, Any]] = Field(default_factory=list)
    chronicle_cursor: int = -1
    match_stats: Dict[str, Dict[str, int]] = Field(default_factory=dict)  # player_id -> contatori
    eliminations: List[Dict[str, Any]] = Field(default_factory=list)      # [{player_id, turn, abandoned}]

    @model_validator(mode="before")
    @classmethod
    def _legacy_single_bot(cls, data: Any) -> Any:
        # Partite di pratica salvate quando esisteva un solo Bot (campo bot_player_id)
        if isinstance(data, dict) and data.get("bot_player_id") and not data.get("bot_player_ids"):
            data = {**data, "bot_player_ids": [data["bot_player_id"]]}
        return data

    def is_bot(self, player_id: str) -> bool:
        return player_id in self.bot_player_ids

    @property
    def current_player(self) -> Player:
        return self.players[self.current_player_index]

    def get_player(self, player_id: str) -> Optional[Player]:
        for p in self.players:
            if p.id == player_id:
                return p
        return None

    def alive_players(self) -> List[Player]:
        return [p for p in self.players if p.is_alive]

    # ----- mazzo e scarti: comuni o personali -----

    def deck_of(self, player_id: str) -> List[str]:
        """Il mazzo da cui pesca il giocatore (la lista vera: si può modificare)."""
        return self.get_player(player_id).deck if self.personal_decks else self.deck

    def discards_of(self, player_id: str) -> List[str]:
        """Gli scarti che il giocatore rimescola quando finisce il mazzo."""
        return self.get_player(player_id).discard_pile if self.personal_decks else self.discard_pile

    def _pile_for(self, instance_id: str) -> List[str]:
        if not self.personal_decks:
            return self.discard_pile
        return self.players[int(instance_id.rsplit("_", 1)[1]) // OWNER_SPAN].discard_pile

    def discard(self, instance_id: str) -> None:
        """Mette la carta negli scarti: quelli comuni o quelli del suo
        proprietario, chiunque la controllasse."""
        self._pile_for(instance_id).append(instance_id)

    def undiscard(self, instance_id: str) -> bool:
        """Riprende dagli scarti una carta appena scartata (False se non c'è)."""
        pile = self._pile_for(instance_id)
        if instance_id not in pile:
            return False
        pile.remove(instance_id)
        return True

    def mana_for_turn(self, turn: int) -> int:
        """Mana assegnato al giocatore in base al numero di turno."""
        if turn <= 2:
            return 1
        elif turn <= 4:
            return 2
        elif turn <= 6:
            return 3
        elif turn <= 9:
            return 4
        else:
            return 5

    def add_log(self, player_id: str, action: str, **detail: Any) -> None:
        self.log.append(ActionLog(
            turn=self.turn,
            player_id=player_id,
            action=action,
            detail=dict(detail),
        ))
