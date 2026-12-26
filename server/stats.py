"""
Storico dell'uso delle carte.

Tre livelli, tutti scritti quando una partita finisce (storage.save_game) o, per
quelle mai concluse, dalla pulizia:

- `match_players`: la fonte, una riga per posto al tavolo con i contatori di
  ogni carta (engine/usage.py). Non scade.
- `card_stats`: somme già pronte per ambito, carta, revisione e numero di
  giocatori. Si può sempre ricostruire dalla fonte (`rebuild`).
- `card_revisions`: com'era la carta in ogni sua revisione.

Ambiti (`scope`):
    acc:<id>     un account: tutte le sue partite concluse
    umani        umani in partite senza Bot   }  solo partite decise al tavolo:
    misti        umani in partite con dei Bot  }  quelle finite perché l'ultimo
    bot:<liv.>   i Bot, per livello            }  avversario ha abbandonato no
La carta '*' tiene il totale delle partite e delle vittorie dell'ambito.
"""

from __future__ import annotations
import json
import time
from typing import Any, Dict, List, Optional, Tuple

from engine.game import game_mode
from engine.models import GameState
from engine.usage import card_revisions, card_usage, is_test_game
from server.storage import _q, get_conn, get_player_by_token

# Per ogni carta: partite (g) e vittorie (w) in cui era nella mano iniziale
# (open), è arrivata in mano (seen), è stata giocata (play); poi le copie.
COUNTERS = ("open_g", "open_w", "seen_g", "seen_w", "play_g", "play_w",
            "drawn", "played", "walls", "completed", "prodigies", "hordes", "turn_sum")
TOTAL = "*"

SCHEMA = (
    """
    CREATE TABLE IF NOT EXISTS match_players (
        game_id     TEXT NOT NULL,
        player_id   TEXT NOT NULL,
        seat        INTEGER NOT NULL,
        account_id  TEXT,
        side        TEXT NOT NULL,
        players     INTEGER NOT NULL,
        outcome     TEXT NOT NULL,
        balanced    INTEGER NOT NULL,
        turns       INTEGER,
        ended_at    TEXT,
        cards       TEXT NOT NULL,
        PRIMARY KEY (game_id, player_id)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_match_players_account ON match_players(account_id, ended_at)",
    f"""
    CREATE TABLE IF NOT EXISTS card_stats (
        scope    TEXT NOT NULL,
        card_id  TEXT NOT NULL,
        rev      TEXT NOT NULL,
        players  INTEGER NOT NULL,
        {', '.join(f'{c} INTEGER NOT NULL DEFAULT 0' for c in COUNTERS)},
        PRIMARY KEY (scope, card_id, rev, players)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS card_revisions (
        card_id     TEXT NOT NULL,
        rev         TEXT NOT NULL,
        data        TEXT NOT NULL,
        first_seen  TEXT,
        PRIMARY KEY (card_id, rev)
    )
    """,
)

_Key = Tuple[str, str, str, int]
_Sums = Dict[_Key, Dict[str, int]]


# ---------------------------------------------------------------------------
# Scrittura
# ---------------------------------------------------------------------------

def record(conn, state: GameState, ended_at: Optional[str]) -> bool:
    """Registra la partita, una volta sola (False se c'era già). Tutorial e
    partite di prova non si registrano. Il chiamante gestisce la transazione."""
    if game_mode(state) == "tutorial" or is_test_game(state):
        return False
    accounts = {r["player_id"]: r["account_id"] for r in conn.execute(
        _q("SELECT player_id, account_id FROM players WHERE game_id = ?"), (state.game_id,)).fetchall()}
    usage = card_usage(state)
    abandoned = {e["player_id"] for e in state.eliminations if e.get("abandoned")}
    # Decisa al tavolo: l'ultimo eliminato è stato battuto, non se n'è andato
    balanced = bool(state.winner_id) and not (state.eliminations and state.eliminations[-1].get("abandoned"))
    sums: _Sums = {}
    for seat, p in enumerate(state.players):
        side = (f"bot:{state.bot_difficulty}" if state.is_bot(p.id)
                else "misti" if state.bot_player_ids else "umani")
        outcome = ("won" if p.id == state.winner_id else "abandoned" if p.id in abandoned
                   else "lost" if state.winner_id else "unfinished")
        row = {"game_id": state.game_id, "player_id": p.id, "seat": seat, "account_id": accounts.get(p.id),
               "side": side, "players": len(state.players), "outcome": outcome, "balanced": int(balanced),
               "turns": state.turn, "ended_at": ended_at, "cards": json.dumps(usage[p.id], separators=(",", ":"))}
        done = conn.execute(
            _q(f"INSERT INTO match_players ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})"
               " ON CONFLICT (game_id, player_id) DO NOTHING"), tuple(row.values()))
        if done.rowcount < 1:
            return False
        _add_row(sums, row)
    _write(conn, sums)
    _save_revisions(conn, {c for cards in usage.values() for c in cards}, ended_at)
    return True


def _add_row(sums: _Sums, row: Any, only: Optional[str] = None) -> None:
    """Somma una riga di `match_players` negli ambiti a cui appartiene (o solo in `only`)."""
    if row["outcome"] == "unfinished":
        return
    scopes = [f"acc:{row['account_id']}"] if row["account_id"] else []
    # Chi abbandona a metà partita non dice nulla sulle sue carte
    if row["balanced"] and row["outcome"] != "abandoned":
        scopes.append(row["side"])
    if only:
        scopes = [s for s in scopes if s == only]
    won = int(row["outcome"] == "won")
    cards = json.loads(row["cards"])
    for scope in scopes:
        played = sum(c.get("p", 0) for c in cards.values())
        _bump(sums, (scope, TOTAL, "", row["players"]), seen_g=1, seen_w=won, played=played,
              walls=sum(c.get("w", 0) for c in cards.values()))
        for card_id, c in cards.items():
            o, p = c.get("o", 0), c.get("p", 0)
            seen = c.get("d", 0) or p
            _bump(sums, (scope, card_id, c["r"], row["players"]),
                  open_g=int(o > 0), open_w=won * int(o > 0), seen_g=int(seen > 0), seen_w=won * int(seen > 0),
                  play_g=int(p > 0), play_w=won * int(p > 0), drawn=c.get("d", 0), played=p, walls=c.get("w", 0),
                  completed=c.get("c", 0), prodigies=c.get("x", 0), hordes=c.get("h", 0), turn_sum=c.get("t", 0))


def _bump(sums: _Sums, key: _Key, **values: int) -> None:
    entry = sums.setdefault(key, dict.fromkeys(COUNTERS, 0))
    for k, v in values.items():
        entry[k] += v


def _write(conn, sums: _Sums) -> None:
    if not sums:
        return
    cols = ", ".join(COUNTERS)
    # In ordine di chiave: due partite che finiscono insieme non si bloccano a vicenda
    conn.cursor().executemany(
        _q(f"INSERT INTO card_stats (scope, card_id, rev, players, {cols})"
           f" VALUES (?, ?, ?, ?, {', '.join('?' * len(COUNTERS))})"
           " ON CONFLICT (scope, card_id, rev, players) DO UPDATE SET "
           + ", ".join(f"{c} = card_stats.{c} + excluded.{c}" for c in COUNTERS)),
        [(*key, *(sums[key][c] for c in COUNTERS)) for key in sorted(sums)],
    )


_saved_revisions: set = set()


def _save_revisions(conn, card_ids, now: Optional[str]) -> None:
    revisions = card_revisions()
    todo = sorted(c for c in card_ids if c not in _saved_revisions)
    if not todo:
        return
    conn.cursor().executemany(
        _q("INSERT INTO card_revisions (card_id, rev, data, first_seen) VALUES (?, ?, ?, ?)"
           " ON CONFLICT (card_id, rev) DO NOTHING"),
        [(c, revisions[c][0], json.dumps(revisions[c][1], ensure_ascii=False), now) for c in todo])
    _saved_revisions.update(todo)


def claim(account_id: str, game_id: str, session_token: str) -> bool:
    """Assegna all'account una partita giocata da ospite, in corso o già finita.
    La prova che era sua è il token di quella partita."""
    player = get_player_by_token(session_token)
    if player is None or player["game_id"] != game_id or player["account_id"]:
        return False
    with get_conn() as conn:
        # La condizione su account_id è ripetuta: due richieste insieme non contano doppio
        done = conn.execute(
            _q("UPDATE players SET account_id = ? WHERE game_id = ? AND player_id = ? AND account_id IS NULL"
               " AND NOT EXISTS (SELECT 1 FROM players o WHERE o.game_id = ? AND o.account_id = ?)"),
            (account_id, game_id, player["player_id"], game_id, account_id))
        if done.rowcount < 1:
            return False
        conn.execute(_q("UPDATE match_players SET account_id = ? WHERE game_id = ? AND player_id = ?"),
                     (account_id, game_id, player["player_id"]))
        row = conn.execute(_q("SELECT * FROM match_players WHERE game_id = ? AND player_id = ?"),
                           (game_id, player["player_id"])).fetchone()
        if row:
            sums: _Sums = {}
            _add_row(sums, row, only=f"acc:{account_id}")
            _write(conn, sums)
    return True


def forget_account(conn, account_id: str) -> None:
    """Stacca un account dallo storico: le partite restano, anonime, perché
    servono al bilanciamento; le sue somme e il suo nome spariscono."""
    rows = conn.execute(_q(
        "SELECT m.game_id, m.seat, h.players, h.winner FROM match_players m"
        " JOIN match_history h ON h.game_id = m.game_id WHERE m.account_id = ?"), (account_id,)).fetchall()
    for r in rows:
        players = json.loads(r["players"])
        name = players[r["seat"]]["name"]
        players[r["seat"]]["name"] = "Giocatore"
        conn.execute(_q("UPDATE match_history SET players = ?, winner = ? WHERE game_id = ?"),
                     (json.dumps(players, ensure_ascii=False),
                      "Giocatore" if r["winner"] == name else r["winner"], r["game_id"]))
    conn.execute(_q("DELETE FROM card_stats WHERE scope = ?"), (f"acc:{account_id}",))
    conn.execute(_q("UPDATE match_players SET account_id = NULL WHERE account_id = ?"), (account_id,))
    conn.execute(_q("UPDATE players SET account_id = NULL WHERE account_id = ?"), (account_id,))


def rebuild() -> int:
    """Rifà `card_stats` da `match_players` (dopo aver cambiato cosa si somma)."""
    sums: _Sums = {}
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM match_players").fetchall()
        for row in rows:
            _add_row(sums, row)
        conn.execute("DELETE FROM card_stats")
        _write(conn, sums)
    return len(rows)


# ---------------------------------------------------------------------------
# Lettura
# ---------------------------------------------------------------------------

def totals(scopes: List[str], current_only: bool = False) -> Dict[str, Dict[str, int]]:
    """{card_id: contatori} sommati sugli ambiti; con `current_only` le carte
    contano solo nella revisione attuale. La chiave '*' è il totale."""
    with get_conn() as conn:
        rows = conn.execute(
            _q(f"SELECT * FROM card_stats WHERE scope IN ({', '.join('?' * len(scopes))})"), tuple(scopes)).fetchall()
    revisions = card_revisions()
    out: Dict[str, Dict[str, int]] = {}
    for r in rows:
        card_id = r["card_id"]
        if card_id != TOTAL and (card_id not in revisions or (current_only and r["rev"] != revisions[card_id][0])):
            continue
        entry = out.setdefault(card_id, dict.fromkeys(COUNTERS, 0))
        for c in COUNTERS:
            entry[c] += r[c]
    return out


def _view(sums: Dict[str, Dict[str, int]]) -> dict:
    """Forma per i client: totali e carte, senza i contatori a zero."""
    total = sums.pop(TOTAL, None) or dict.fromkeys(COUNTERS, 0)
    return {"games": total["seen_g"], "wins": total["seen_w"], "played": total["played"], "walls": total["walls"],
            "cards": {c: {k: v for k, v in s.items() if v} for c, s in sums.items()}}


_GENERAL_SECONDS = 600
_general: Dict[str, Any] = {"at": 0.0, "data": None}


def general() -> dict:
    """Le carte in mano a tutti i giocatori umani. Tenuta in memoria per dieci
    minuti: è uguale per tutti e il database non va svegliato a ogni visita."""
    if _general["data"] is None or time.monotonic() - _general["at"] > _GENERAL_SECONDS:
        _general.update(at=time.monotonic(), data=_view(totals(["umani", "misti"], current_only=True)))
    return _general["data"]


def personal(account_id: str) -> dict:
    return _view(totals([f"acc:{account_id}"]))


def matches(account_id: str, before: Optional[str] = None, limit: int = 20) -> dict:
    """Ultime partite dell'account, dalla più recente; `before` (la data
    dell'ultima già vista) chiede le precedenti."""
    with get_conn() as conn:
        rows = conn.execute(
            _q("SELECT m.game_id, m.seat, m.outcome, m.turns, m.ended_at, m.cards, h.mode, h.players, h.bot_difficulty"
               " FROM match_players m JOIN match_history h ON h.game_id = m.game_id"
               " WHERE m.account_id = ? AND (? = '' OR m.ended_at < ?) ORDER BY m.ended_at DESC LIMIT ?"),
            (account_id, before or "", before or "", limit + 1)).fetchall()
    out = []
    for r in rows[:limit]:
        cards = json.loads(r["cards"])
        top = sorted((c for c in cards if cards[c].get("p")), key=lambda c: (-cards[c]["p"], cards[c].get("t", 0)))
        out.append({
            "outcome": r["outcome"], "turns": r["turns"], "ended_at": r["ended_at"], "mode": r["mode"],
            "bot_difficulty": r["bot_difficulty"], "top": top[:3],
            "opponents": [{"name": p["name"], "bot": p["bot"]}
                          for i, p in enumerate(json.loads(r["players"])) if i != r["seat"]],
        })
    return {"matches": out, "more": len(rows) > limit}
