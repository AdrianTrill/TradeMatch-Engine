"""The final test: the AI's three levels and every rival, on 10,000 markets that nothing has ever been chosen by.

It runs once. The result is written to final.json, and from then on this only shows it: running it again after changing
something would turn the test into one more tuning set.

    uv run final.py
"""

import json
from pathlib import Path

import numpy as np

import evaluate
import export
import tradematch as tm
import tune
from compare import head_to_head

RESULT = Path(__file__).with_name("final.json")
GAMES = Path(__file__).with_name("runs") / "final.npz"  # every game's result, for questions that come up later

# The market everyone trained and was tuned in, and four they have never seen, for which nothing is adjusted.
MARKETS = {
    "the market it trained in": {},
    "twice the volatility": {"volatility": 0.7},
    "three times the news": {"news_probability": 1.2e-3},
    "one market maker instead of four": {"market_makers": 1},
    "old orders picked off at once": {"arbitrageurs": 1},
}

NAMES = {
    "Nothing": "Nothing",
    "SimpleMaker": "Simple market maker",
    "AvellanedaStoikov": "Avellaneda-Stoikov formula",
    "OneLineRule": "One-line rule",
    "LinearForecast": "Linear forecast",
}


def summary(profits: np.ndarray) -> dict[str, float]:
    mean, margin = evaluate.mean_and_margin(profits)
    return {"mean": round(mean, 2), "margin": round(margin, 2)}


def cell(each: dict[str, float]) -> str:
    return f"{each['mean']:,.0f} ± {each['margin']:.0f}".replace("-0 ±", "0 ±")


def run(seeds: range) -> tuple[dict, dict[str, np.ndarray]]:
    """What everyone makes in each market, how far ahead of each rival each level is, and how often it wins.

    Returns that, and the dollars of every game behind it.
    """
    levels = {level.name.capitalize(): export.playing(tm.duel_ai(level)) for level in tm.DuelLevel.__members__.values()}
    rivals = {"Nothing": evaluate.hold, **tune.load()}
    result = {"games": len(seeds), "first_seed": seeds.start, "markets": {}, "wins": {}}
    games = {}
    for name, market in MARKETS.items():
        profits = {
            player: evaluate.play(strategy, seeds, **market) for player, strategy in (levels | rivals).items()
        }
        games |= {f"{name}: {player}": profit for player, profit in profits.items()}
        made = {player: summary(profit) for player, profit in profits.items()}
        ahead = {level: {rival: summary(profits[level] - profits[rival]) for rival in rivals} for level in levels}
        result["markets"][name] = {"made": made, "ahead": ahead}
        print(f"{name}: " + ", ".join(f"{player} {cell(each)}" for player, each in made.items()), flush=True)
    for level, play in levels.items():
        leads = {rival: head_to_head(play, against, seeds) for rival, against in rivals.items()}
        games |= {f"{level} against {rival}": lead for rival, lead in leads.items()}
        result["wins"][level] = {rival: round(float((lead > 0).mean()), 4) for rival, lead in leads.items()}
        print(f"{level} wins: " + ", ".join(f"{r} {w:.0%}" for r, w in result["wins"][level].items()), flush=True)
    return result, games


def show(result: dict) -> None:
    """Prints the result as the tables of the README."""
    first, wins = result["markets"]["the market it trained in"], result["wins"]["Hard"]
    print(f"\n{result['games']:,} markets, in dollars a game, with 95% confidence intervals\n")
    print("| | Alone in the market | Hard makes more by | Hard wins |\n| --- | ---: | ---: | ---: |")
    for player, made in first["made"].items():
        lead = first["ahead"]["Hard"].get(player)
        compared = f" {cell(lead)} | {wins[player]:.0%} |" if lead else " | |"
        print(f"| {NAMES.get(player, player)} | {cell(made)} |{compared}")

    players = [player for player in first["made"] if player != "Nothing"]
    titles = ["Market", *(NAMES.get(player, player) for player in players), "Hard's lead over the best rival"]
    print("\n| " + " | ".join(titles) + " |")
    print("| --- |" + " ---: |" * (len(players) + 1))
    for name, market in result["markets"].items():
        leads = market["ahead"]["Hard"]
        rival = min(leads, key=lambda rival: leads[rival]["mean"])
        made = (cell(market["made"][player]) for player in players)
        print("| " + " | ".join([name, *made, f"{cell(leads[rival])} ({NAMES[rival]})"]) + " |")


def main() -> None:
    if RESULT.exists():
        print("The final test has been run, and runs only once. This is what it found.")
    else:
        result, games = run(evaluate.FINAL_TEST)
        GAMES.parent.mkdir(exist_ok=True)
        np.savez_compressed(GAMES, **games)
        RESULT.write_text(json.dumps(result, indent=2) + "\n")
    show(json.loads(RESULT.read_text()))


if __name__ == "__main__":
    main()
