"""
Rapporto sull'uso delle carte, per i bilanciamenti.

    python -m server.card_report                          umani, tutte le partite
    python -m server.card_report --scope bot:hard         i Bot Difficili fra loro e contro gli umani
    python -m server.card_report --scope umani misti --players 2 --sort play
    python -m server.card_report --csv carte.csv          per un foglio di calcolo
    python -m server.card_report --rebuild                rifà le somme dalla fonte

Legge il database locale o, con DATABASE_URL, quello di produzione.

Come leggerlo. «iniz», «mano» e «gioc» dicono quanto vince, rispetto alla media
dell'ambito, chi ha avuto la carta nella mano iniziale, chi l'ha avuta in mano e
chi l'ha giocata (punti percentuali ± errore). La prima è la più affidabile: la
mano iniziale è casuale, mentre chi vince gioca più a lungo e quindi vede e
gioca più carte, qualunque esse siano. Un numero più piccolo del suo errore non
dice niente.
"""

from __future__ import annotations
import argparse
import csv
from typing import Dict, List, Optional

from engine.usage import card_revisions
from server.stats import COUNTERS, TOTAL, rebuild
from server.storage import _q, get_conn, init_db

SORTS = {"open": "iniz", "seen": "mano", "play": "gioc", "used": "usata%"}


def _sums(scopes: List[str], players: Optional[int], old: bool) -> Dict[tuple, Dict[str, int]]:
    with get_conn() as conn:
        rows = conn.execute(_q(f"SELECT * FROM card_stats WHERE scope IN ({', '.join('?' * len(scopes))})"),
                            tuple(scopes)).fetchall()
    revisions, out = card_revisions(), {}
    for r in rows:
        current = r["card_id"] == TOTAL or revisions.get(r["card_id"], ("",))[0] == r["rev"]
        if (players and r["players"] != players) or not (current or old):
            continue
        entry = out.setdefault((r["card_id"], r["rev"]), dict.fromkeys(COUNTERS, 0))
        for c in COUNTERS:
            entry[c] += r[c]
    return out


def _edge(wins: int, games: int, base: float) -> tuple:
    """Vantaggio in punti sulla media, con l'errore standard."""
    if not games:
        return None, None
    rate = wins / games
    return 100 * (rate - base), 100 * (max(rate * (1 - rate), 0.05) / games) ** 0.5


def report(scopes: List[str], players: Optional[int], old: bool, sort: str) -> List[dict]:
    sums = _sums(scopes, players, old)
    total = sums.pop((TOTAL, ""), None)
    if not total:
        return []
    base = total["seen_w"] / total["seen_g"]
    revisions, out = card_revisions(), []
    for (card_id, rev), s in sums.items():
        current = revisions.get(card_id, ("", {}))
        row = {"carta": current[1].get("name", card_id), "rev": rev, "attuale": rev == current[0],
               "partite": s["seen_g"], "usata%": 100 * s["play_g"] / s["seen_g"] if s["seen_g"] else 0,
               "muro%": 100 * s["walls"] / s["drawn"] if s["drawn"] else 0,
               "turno": s["turn_sum"] / s["play_g"] if s["play_g"] else None}
        for name, key in (("iniz", "open"), ("mano", "seen"), ("gioc", "play")):
            row[name], row[f"±{name}"] = _edge(s[f"{key}_w"], s[f"{key}_g"], base)
        out.append(row)
    out.sort(key=lambda r: (r[SORTS[sort]] is None, -(r[SORTS[sort]] or 0)))
    print(f"{total['seen_g']} posti al tavolo in {', '.join(scopes)}, vittorie {base:.1%}")
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--scope", nargs="+", default=["umani", "misti"], help="umani, misti, bot:easy, bot:normal, bot:hard")
    ap.add_argument("--players", type=int, choices=(2, 3, 4), help="solo le partite con tanti giocatori")
    ap.add_argument("--old", action="store_true", help="anche le revisioni precedenti delle carte")
    ap.add_argument("--sort", choices=SORTS, default="open")
    ap.add_argument("--csv", metavar="FILE")
    ap.add_argument("--rebuild", action="store_true")
    args = ap.parse_args()
    init_db()
    if args.rebuild:
        print(f"Somme rifatte da {rebuild()} righe.")
        return
    rows = report(args.scope, args.players, args.old, args.sort)
    if not rows:
        print("Nessuna partita registrata per questo ambito.")
        return
    if args.csv:
        with open(args.csv, "w", newline="", encoding="utf-8-sig") as f:
            writer = csv.DictWriter(f, fieldnames=list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)
        print(f"Scritto {args.csv}")
        return
    num = lambda v, w=6, sign="": f"{v:>{sign}{w}.1f}" if v is not None else " " * (w - 1) + "-"
    print(f"{'carta':24s}{'partite':>8s}{'usata%':>8s}{'muro%':>7s}{'turno':>7s}{'iniz':>14s}{'mano':>14s}{'gioc':>14s}")
    for r in rows:
        name = r["carta"] + ("" if r["attuale"] else f" ({r['rev']})")
        print(f"{name:24s}{r['partite']:8d}{num(r['usata%'], 8)}{num(r['muro%'], 7)}{num(r['turno'], 7)}"
              + "".join(f"{num(r[k], 8, '+')} ±{num(r[f'±{k}'], 4)}" for k in ("iniz", "mano", "gioc")))


if __name__ == "__main__":
    main()
