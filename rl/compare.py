"""Plays the AI and every tuned strategy on the same markets, and says how sure the differences are.

    uv run compare.py runs/short            # on the progress markets
"""

import argparse
import re
from pathlib import Path

import numpy as np

import evaluate
import ppo
import tune


def head_to_head(one: evaluate.Strategy, other: evaluate.Strategy, seeds) -> np.ndarray:
    """How much more one makes than the other in the same market, in dollars.

    They play it twice and trade seats in between, since the player's orders go first when both move at once.
    """
    if other is evaluate.hold:
        return evaluate.play(one, seeds)
    first, second = evaluate.play_both(one, other, seeds), evaluate.play_both(other, one, seeds)
    return np.stack([first[0] - first[1], second[1] - second[0]])


def shown(profits: np.ndarray) -> str:
    return "{:,.0f} ± {:,.0f}".format(*evaluate.mean_and_margin(profits))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("folder", type=Path, help="where ppo.py saved the AI")
    parser.add_argument("--games", type=int, default=2_000)
    options = parser.parse_args()
    seeds, trader = evaluate.PROGRESS[: options.games], ppo.load(options.folder)

    rivals = {"nothing": evaluate.hold, **tune.load()}
    ai = evaluate.play(trader.play, seeds)
    print(f"{options.games:,} markets that nobody trained or was tuned on, in dollars a game, with 95% confidence\n")
    print(f"{'':20}{'alone in the market':>22}{'the AI makes more by':>24}{'the AI wins against it':>26}")
    print(f"{'the AI':20}{shown(ai):>22}")
    for name, rival in rivals.items():
        alone = evaluate.play(rival, seeds)
        lead = head_to_head(trader.play, rival, seeds)
        words = re.sub("(?<=[a-z])(?=[A-Z])", " ", name)
        print(f"{words:20}{shown(alone):>22}{shown(ai - alone):>24}{(lead > 0).mean():>25.0%}", flush=True)


if __name__ == "__main__":
    main()
