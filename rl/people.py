"""Stand-ins for the people who will play the AI: how often simple habits beat it, and which of them pay.

They look at the market every few seconds, and what they decide reaches it a second and a half later: a second to make
up their minds, and the half second that every move takes. Real people will differ. These are for setting the AI's
levels, and for finding out what a beginner can be told that is true.

    uv run people.py                        # the three levels
    uv run people.py runs/full 20 40 60     # a training run after so many steps of learning, to choose levels from
"""

import argparse
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

import evaluate
import export
import ppo
import tradematch as tm
from strategies import imbalance

MARKET_ORDER = 50  # ticks past the best price, which is as good as any price at all

# The shares somebody wants to hold after a look at the market, as a part of their usual size, or NaN for no change.
Habit = Callable[[np.ndarray, np.random.Generator], np.ndarray]


def follow(signal: np.ndarray, least: float) -> np.ndarray:
    return np.where(signal >= least, 1.0, np.where(signal <= -least, -1.0, np.nan))


def trend(seen: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Goes the way the price has gone for five seconds, if it has gone anywhere. The page's hint says to."""
    return follow(seen["mids"][:, 0] - seen["mids"][:, 5], 2)


def best_prices(seen: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Buys when twice as many shares are wanted as offered at the best prices, and sells when it is the reverse."""
    return follow(imbalance(seen), 1 / 3)


def whole_book(seen: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """The same, for all the prices on the screen."""
    return follow(imbalance(seen, 7), 1 / 3)


def guess(seen: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    return rng.choice([-1.0, 0.0, 1.0], len(seen))


@dataclass
class Person:
    habit: Habit
    every: int = 3  # seconds from one look to the next
    shares: int = 1_000
    rng: np.random.Generator = field(default_factory=lambda: np.random.default_rng(1))
    wanted: np.ndarray | None = None
    left: int = 0

    def __call__(self, seen: np.ndarray, moves: np.ndarray) -> None:
        before, self.left = self.left, seen["seconds_left"][0]
        if self.left > before:  # another game
            self.start, self.wanted = self.left, None
        moves["kind"] = tm.MoveKind.HOLD
        if self.wanted is not None:
            change = np.nan_to_num(self.wanted * self.shares - seen["account"]["position"]).astype(int)
            moves["kind"] = np.where(change > 0, tm.MoveKind.BUY, np.where(change < 0, tm.MoveKind.SELL, tm.MoveKind.HOLD))
            moves["bid_price"] = seen["ask_prices"][:, 0] + MARKET_ORDER
            moves["ask_price"] = np.maximum(seen["bid_prices"][:, 0] - MARKET_ORDER, 1)
            moves["bid_quantity"], moves["ask_quantity"] = np.maximum(change, 0), np.maximum(-change, 0)
        looks = (self.start - self.left) % self.every == 0
        self.wanted = self.habit(seen, self.rng) if looks else None


PEOPLE = {
    "does nothing": evaluate.hold,
    "guesses every 10 s, with 500 shares": Person(guess, every=10, shares=500),
    "trusts the whole order book": Person(whole_book),
    "trusts the best prices": Person(best_prices),
    "follows the trend, with 500 shares": Person(trend, shares=500),
    "follows the trend": Person(trend),
}


def trend_goes_on(seeds) -> tuple[float, float]:
    """How often a price that has moved for five seconds goes on the same way, and how often it turns back.

    That is over the five seconds from when somebody could have acted on it.
    """
    batch, middles = tm.DuelBatch(len(seeds)), []
    batch.reset(seeds)
    while not batch.finished:
        middles.append(batch.observations["mids"][:, tm.Seat.AI, 0].copy())
        batch.step()
    middles = np.stack(middles)
    before, after = middles[5:-6] - middles[:-11], middles[11:] - middles[6:-5]
    moved = np.abs(before) >= 2
    same_way = np.sign(before[moved]) * after[moved]
    return (same_way > 0).mean(), (same_way < 0).mean()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("folder", type=Path, nargs="?")
    parser.add_argument("steps", type=int, nargs="*")
    parser.add_argument("--games", type=int, default=2_000)
    options = parser.parse_args()
    seeds = evaluate.TUNING[-options.games :]
    if options.folder:
        steps = options.steps or [None]
        levels = {str(step or "end"): ppo.load(options.folder, step).play for step in steps}
    else:
        levels = {name.capitalize(): export.playing(tm.duel_ai(level)) for name, level in tm.DuelLevel.__members__.items()}
    print(f"How often each ends ahead of the AI, in {options.games:,} markets they trade in together\n")
    print(f"{'':37}{'makes alone':>12}" + "".join(f"{name:>10}" for name in levels))
    print(f"{'the AI':37}{'':>12}" + "".join(f"{evaluate.play(ai, seeds).mean():>10,.0f}" for ai in levels.values()))
    for name, person in PEOPLE.items():
        wins = []
        for ai in levels.values():
            theirs, own = evaluate.play_both(ai, person, seeds)
            wins.append((own > theirs).mean())
        print(f"{name:37}{evaluate.play(person, seeds).mean():>12,.0f}" + "".join(f"{win:>10.0%}" for win in wins), flush=True)
    on, back = trend_goes_on(seeds[:1_000])
    print(f"\nA price that has moved for five seconds goes on the same way {on:.0%} of the time, and turns back {back:.0%}.")


if __name__ == "__main__":
    main()
