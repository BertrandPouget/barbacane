"""
Laboratorio dei mazzi personali: misura i mazzi tematici e le regole di costruzione
di assets/data/decks.json, facendo giocare i Bot tra loro.

    python -m bot_factory.decks arena  [--seconds 55] [--level hard]   girone tra i mazzi tematici
    python -m bot_factory.decks random [--seconds 55]                  mazzi casuali regolari: quanto pesa ogni carta
    python -m bot_factory.decks campaign [--seconds 55] [--stages soci fiera]   difficoltà delle tappe della campagna
    python -m bot_factory.decks check                                  i mazzi pronti rispettano le regole?

`campaign` fa giocare al posto del giocatore un Bot Normale, con i mazzi di partenza
e con quelli tematici completi. Nelle altre misure ogni partita è a due. `arena` alterna chi comincia, quindi i risultati non
dipendono dal vantaggio del primo turno, che viene riportato a parte.
"""

from __future__ import annotations
import argparse
import itertools
import multiprocessing as mp
import os
import random
import time

from engine.bot import play as bot
from engine.bot.play import PROFILES, Profile
from engine.cards import CARD_REGISTRY
from engine.campaign import STAGE_BY_ID, STAGES, create_stage_game
from engine.deckbuilding import DECK_SIZE, RULES, SPECIES, STARTERS, THEMES, deck_errors, max_copies, theme_deck
from engine.game import create_game

# "fast": un'azione alla volta e quasi nessuna imprecisione. Serve a giocare molte partite
FAST = Profile(depth=1, beam1=0, beam2=0, noise=0.05, layout_noise=0.0)
MAX_TURNS = 160
CAMPAIGN_DECKS = {"partenza": STARTERS, "tematico": THEMES}


def play(decks, profiles, first=None):
    """Una partita: (posto del vincitore o None, posto di chi ha cominciato, turno finale)."""
    state = create_game([f"Bot {i}" for i in range(len(decks))], decks=decks, first_player=first)
    return finish(state, profiles)


def finish(state, profiles):
    """Fa giocare ai Bot la partita fino in fondo."""
    state.bot_player_ids = [p.id for p in state.players]
    bot.PLAYER_PROFILES = dict(zip(state.bot_player_ids, profiles))
    start, turns = state.first_player_index, 0
    while not state.winner_id and turns < MAX_TURNS:
        bot.run_bot_turn(state)
        turns += 1
    winner = next((i for i, p in enumerate(state.players) if p.id == state.winner_id), None)
    return winner, start, state.turn


def random_deck(rng):
    """Mazzo casuale che rispetta le regole di costruzione."""
    cards = list(CARD_REGISTRY.values())
    while True:
        species = rng.sample(SPECIES, rng.randint(1, len(SPECIES)))
        deck = {}

        def take(pool, n):
            pool = [c.id for c in pool for _ in range(max_copies(c.id))]
            rng.shuffle(pool)
            for cid in pool[:n]:
                deck[cid] = deck.get(cid, 0) + 1

        recruits = [c for c in cards if c.type == "warrior" and c.subtype == "recruit" and c.species in species]
        take(recruits, rng.randint(RULES["min_recruits"], 16))
        take([c for c in cards if c.type == "warrior" and c.evolves_from in deck], rng.randint(2, 6))
        spells = [c for c in cards if c.type == "spell"] if "maga" in species else []
        take(spells, rng.randint(4, RULES["max_spells"]))
        take([c for c in cards if c.type == "building"], max(0, DECK_SIZE - sum(deck.values())))
        if not deck_errors(deck):
            return {"name": "", "cards": deck}


def _job(args):
    mode, seed, level, deadline, pair = args
    if time.time() > deadline:
        return []
    random.seed(seed)
    profile = PROFILES.get(level, FAST)
    if mode == "arena":
        a, b = pair
        winner, start, turn = play([theme_deck(a), theme_deck(b)], [profile] * 2, first=seed % 2)
        return [(a, b, winner, start, turn)]
    if mode == "campaign":
        stage, (kind, decks) = STAGE_BY_ID[pair], list(CAMPAIGN_DECKS.items())[seed % 2]
        state = create_stage_game(stage["id"], random.choice(list(decks.values())), "Tu", None)
        foe = PROFILES[stage["difficulty"]]
        winner, _, turn = finish(state, [PROFILES["normal"]] + [foe] * len(stage["foes"]))
        return [(stage["id"], kind, winner, turn)]
    out = []
    rng = random.Random(seed)
    for _ in range(4):
        decks = [random_deck(rng), random_deck(rng)]
        out.append((decks[0]["cards"], decks[1]["cards"], *play(decks, [profile] * 2)))
    return out


def run(mode, seconds, level, procs, seed=0, stages=None):
    deadline = time.time() + seconds
    # Ogni coppia di mazzi gioca due partite di fila, una cominciando per parte; ogni
    # tappa anche, una col mazzo di partenza e una col tematico
    pairs = list(itertools.combinations(THEMES, 2)) if mode != "campaign" else stages or list(STAGE_BY_ID)
    jobs = ((mode, seed + i, level, deadline, pairs[(i // 2) % len(pairs)]) for i in range(100_000))
    results = []
    with mp.Pool(procs) as pool:
        for r in pool.imap_unordered(_job, itertools.takewhile(lambda _: time.time() < deadline, jobs)):
            results += r
    return results


def _summary(results):
    done = [r for r in results if r[2] is not None]
    turns = sorted(r[4] for r in results)
    q = lambda p: turns[min(len(turns) - 1, int(len(turns) * p))]
    first = sum(r[2] == r[3] for r in done) / max(1, len(done))
    print(f"{len(results)} partite ({len(results) - len(done)} non finite), "
          f"turni 10/50/90%: {q(.1)}/{q(.5)}/{q(.9)}, vince chi comincia: {first:.1%} "
          f"(±{(first * (1 - first) / max(1, len(done))) ** .5:.1%})")
    return done


def report_arena(results):
    done = _summary(results)
    ids = list(THEMES)
    score = {(a, b): [0, 0] for a in ids for b in ids}
    for a, b, winner, _, _ in done:
        for x, y, won in ((a, b, winner == 0), (b, a, winner == 1)):
            score[x, y][0] += won
            score[x, y][1] += 1
    print(f"{'':12s}" + "".join(f"{i[:8]:>9s}" for i in ids) + "    totale")
    for a in ids:
        row = "".join("        -" if a == b or not score[a, b][1] else f"{score[a, b][0] / score[a, b][1]:9.0%}" for b in ids)
        w, n = (sum(score[a, b][k] for b in ids) for k in (0, 1))
        print(f"{a:12s}{row}   {w / max(1, n):5.1%} ±{(.25 / max(1, n)) ** .5:.1%}")


def report_campaign(results):
    print("Vittorie di un giocatore di livello Normale (partite), col mazzo di partenza e con uno tematico:")
    for stage in STAGES:
        row = f"  {stage['id']:15s} {len(stage['foes'])} × {stage['difficulty']:7s}"
        for kind in CAMPAIGN_DECKS:
            games = [r for r in results if r[0] == stage["id"] and r[1] == kind]
            wins = sum(r[2] == 0 for r in games)
            row += f"  {kind} {wins / max(1, len(games)):4.0%} ({len(games)})"
        if games:
            print(row)


def report_random(results):
    import numpy as np
    done = _summary(results)
    ids = list(CARD_REGISTRY)
    x = np.array([[a.get(c, 0) - b.get(c, 0) for c in ids] + [1 if start == 0 else -1]
                  for a, b, _, start, _ in done], dtype=float)
    y = np.array([winner == 0 for _, _, winner, _, _ in done], dtype=float)
    w = np.zeros(x.shape[1])
    for _ in range(30):   # regressione logistica (Newton) con un po' di regolarizzazione
        p = 1 / (1 + np.exp(-x @ w))
        h = x.T @ (x * (p * (1 - p))[:, None]) + 4 * np.eye(len(w))
        w -= np.linalg.solve(h, x.T @ (p - y) + 4 * w)
    err = np.sqrt(np.diag(np.linalg.inv(h)))
    print("Effetto di una copia in più sulla vittoria (logit; 0,1 = circa 2,5 punti percentuali):")
    for i in np.argsort(-w[:-1]):
        print(f"  {ids[i]:18s} {w[i]:+.2f} ±{err[i]:.2f}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=("arena", "random", "campaign", "check"))
    ap.add_argument("--seconds", type=float, default=55)
    ap.add_argument("--level", default=None, help="easy, normal, hard o fast")
    ap.add_argument("--procs", type=int, default=max(1, (os.cpu_count() or 2) - 1))
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--stages", nargs="*", choices=list(STAGE_BY_ID), help="solo per campaign: quali tappe (tutte)")
    a = ap.parse_args()
    if a.mode == "check":
        for t in THEMES:
            print("tematico", t, deck_errors(THEMES[t]["cards"]) or "ok")
        for t in STARTERS:
            print("partenza", t, deck_errors(STARTERS[t]["cards"]) or "ok")
    elif a.mode == "campaign":
        report_campaign(run("campaign", a.seconds, None, a.procs, a.seed, a.stages))
    elif a.mode == "arena":
        report_arena(run("arena", a.seconds, a.level or "normal", a.procs, a.seed))
    else:
        report_random(run("random", a.seconds, a.level or "fast", a.procs, a.seed))
