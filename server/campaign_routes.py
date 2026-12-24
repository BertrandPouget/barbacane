"""
Endpoint REST della campagna e dei mazzi personali.

Il profilo è anonimo: lo apre un codice generato dal server (BRB-XXXX-XXXX-XXXX),
che il client tiene nel browser e il giocatore può ricopiare su un altro
dispositivo. Il codice viaggia sempre nel corpo della richiesta, mai
nell'indirizzo, così non finisce nei log.
"""

from __future__ import annotations
import re
import secrets
import uuid
from typing import Callable, Dict, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from engine import campaign
from engine.campaign import CampaignError
from server.routes import start_solo_game
from server.storage import create_profile, load_profile, update_profile

router = APIRouter(prefix="/campaign")

_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # senza I, O, 0, 1: si confondono


def _new_code() -> str:
    groups = ["".join(secrets.choice(_ALPHABET) for _ in range(4)) for _ in range(3)]
    return "BRB-" + "-".join(groups)


def _normalize(code: str) -> str:
    """Il codice come scritto dal server, anche se digitato in minuscolo o senza trattini."""
    raw = re.sub(r"[^A-Z0-9]", "", (code or "").upper())
    raw = raw[3:] if raw.startswith("BRB") and len(raw) == 15 else raw
    return f"BRB-{raw[:4]}-{raw[4:8]}-{raw[8:]}"


class ProfileRequest(BaseModel):
    code: str


class StarterRequest(ProfileRequest):
    theme_id: str


class StageRequest(ProfileRequest):
    stage_id: str
    deck_id: str
    player_name: str = "Tu"


class PackRequest(ProfileRequest):
    pack_id: str


class DeckRequest(ProfileRequest):
    deck_id: Optional[str] = None
    name: str = ""
    cards: Dict[str, int] = {}


def _change(code: str, change: Callable[[dict], object]) -> tuple:
    """Applica una modifica al profilo: (profilo, risultato)."""
    try:
        done = update_profile(change, code=_normalize(code))
    except CampaignError as e:
        raise HTTPException(400, str(e))
    if done is None:
        raise HTTPException(404, "Profilo non trovato: controlla il codice.")
    return done


@router.post("/profile/new")
async def api_new_profile():
    code, data = _new_code(), campaign.new_profile()
    create_profile(uuid.uuid4().hex, code, data)
    return {"code": code, "profile": data}


@router.post("/profile")
async def api_profile(req: ProfileRequest):
    code = _normalize(req.code)
    found = load_profile(code)
    if found is None:
        raise HTTPException(404, "Profilo non trovato: controlla il codice.")
    return {"code": code, "profile": found[1]}


@router.post("/starter")
async def api_starter(req: StarterRequest):
    profile, _ = _change(req.code, lambda p: campaign.choose_starter(p, req.theme_id))
    return {"profile": profile}


@router.post("/deck/save")
async def api_save_deck(req: DeckRequest):
    profile, deck = _change(req.code, lambda p: campaign.save_deck(p, req.deck_id, req.name, req.cards))
    return {"profile": profile, "deck": deck}


@router.post("/deck/delete")
async def api_delete_deck(req: DeckRequest):
    profile, _ = _change(req.code, lambda p: campaign.delete_deck(p, req.deck_id or ""))
    return {"profile": profile}


@router.post("/pack/buy")
async def api_buy_pack(req: PackRequest):
    profile, _ = _change(req.code, lambda p: campaign.buy_pack(p, req.pack_id))
    return {"profile": profile}


@router.post("/pack/open")
async def api_open_pack(req: PackRequest):
    profile, cards = _change(req.code, lambda p: campaign.open_pack(p, req.pack_id))
    return {"profile": profile, "cards": cards}


@router.post("/start")
async def api_start_stage(req: StageRequest):
    found = load_profile(_normalize(req.code))
    if found is None:
        raise HTTPException(404, "Profilo non trovato: controlla il codice.")
    profile_id, profile = found
    try:
        if not campaign.is_unlocked(profile, req.stage_id):
            raise CampaignError("Questa tappa non è ancora aperta.")
        deck = campaign.playable_deck(profile, req.deck_id, owned_only=True)
        state = campaign.create_stage_game(req.stage_id, deck, req.player_name.strip()[:20], profile_id)
    except CampaignError as e:
        raise HTTPException(400, str(e))
    return start_solo_game(state)
