#!/usr/bin/env python3
"""
lib/mini.py
Immagini per le minicarte del gioco (le carte piccole in mano e in campo).

La minicarta è disegnata dal client in HTML/CSS (frontend/shared/cardart.js), così i
testi restano nitidi a qualsiasi dimensione. Qui se ne preparano solo le
immagini, in output/mini/ (servite come /card_images/mini/):
  - <id>.webp   l'illustrazione della carta (images/<id>.png), ridotta e con la
                trasparenza; le carte senza illustrazione usano la stessa di
                ripiego della carta intera (card.html), così le due coincidono;
  - sfondo.webp la pergamena di fondo (assets/sfondo.png), ridotta;
  - retro.webp  il dorso con la cornice delle minicarte (card.html, retro con
                mini: true), per i mazzi coperti del gioco (Muri, Vite, Carte Attive).

Le immagini dipendono solo dai file di partenza: rigenerarle dà sempre lo
stesso risultato.

Usato da 2_generate_cards.py.
"""

import tempfile
from pathlib import Path
from typing import Iterable, List

from PIL import Image, ImageDraw

from .cards_data import BACK_CARD
from .render import render_cards

ROOT = Path(__file__).resolve().parent.parent   # card_factory/
IMAGES_DIR = ROOT / "images"
ASSETS_DIR = ROOT / "assets"
MINI_DIR = ROOT / "output" / "mini"

# Illustrazione di ripiego: la stessa di ILLUS_FALLBACK in card.html
FALLBACK_ID = "patrizio"

# Larghezza in pixel: nella minicarta l'illustrazione occupa ~85% della larghezza
# di una carta in mano (~100 px CSS); 320 px restano nitidi anche sugli schermi
# ad alta densità.
WIDTH = 320
QUALITY = 85
SFONDO_WIDTH = 400

# Dorso in formato minicarta: card.html lo disegna a 744×1063 con la cornice delle
# minicarte, più spessa di quella del retro intero, e qui si riduce. Nel gioco il mazzo
# è largo ~100 px CSS: 280 px restano nitidi anche ad alta densità.
BACK_SIZE = (280, 400)
BACK_RADIUS = 16             # come .card-art nel frontend (5.7% della larghezza)


def _save_webp(src: Path, dst: Path, width: int) -> None:
    with Image.open(src) as im:
        im = im.convert("RGBA")
        height = round(im.height * width / im.width)
        im.resize((width, height), Image.LANCZOS).save(dst, "WEBP", quality=QUALITY, method=6)


def make_mini_back(quiet: bool = False) -> Path:
    """Dorso delle minicarte: il retro di card.html con la cornice delle minicarte, ridotto."""
    MINI_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        render_cards([{**BACK_CARD, "mini": True}], {}, Path(tmp), quiet=True)
        with Image.open(Path(tmp) / f"{BACK_CARD['id']}.png") as full:
            out = full.convert("RGBA").resize(BACK_SIZE, Image.LANCZOS)
    # Angoli trasparenti: lo screenshot riempie quelli arrotondati col fondo della pagina
    mask = Image.new("L", BACK_SIZE, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, BACK_SIZE[0] - 1, BACK_SIZE[1] - 1), BACK_RADIUS, fill=255)
    out.putalpha(mask)

    dst = MINI_DIR / "retro.webp"
    out.save(dst, "WEBP", quality=QUALITY, method=6)
    if not quiet:
        print(f"  OK mini/{dst.name}  ({dst.stat().st_size // 1024} KB)")
    return dst


def make_minis(cards: Iterable[dict], quiet: bool = False) -> List[Path]:
    """Scrive l'illustrazione ridotta di ogni carta (salvo il retro) e la pergamena."""
    MINI_DIR.mkdir(parents=True, exist_ok=True)
    written: List[Path] = []

    sfondo = MINI_DIR / "sfondo.webp"
    _save_webp(ASSETS_DIR / "sfondo.png", sfondo, SFONDO_WIDTH)
    written.append(sfondo)
    written.append(make_mini_back(quiet))

    for card in cards:
        cid = card.get("id")
        if not cid or card.get("type") == "back":
            continue
        src = IMAGES_DIR / f"{cid}.png"
        if not src.exists():
            src = IMAGES_DIR / f"{FALLBACK_ID}.png"
        dst = MINI_DIR / f"{cid}.webp"
        _save_webp(src, dst, WIDTH)
        written.append(dst)
        if not quiet:
            print(f"  OK mini/{dst.name}  ({dst.stat().st_size // 1024} KB)"
                  f"{'' if src.stem == cid else '  (illustrazione di ripiego)'}")
    return written
