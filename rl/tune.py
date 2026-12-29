"""Finds the best settings of every strategy the AI is measured against, on the tuning markets.

Each strategy gets the same budget. Many settings, drawn at random, play the same few markets; the best quarter goes on
to four times as many new ones, and the best quarter of those to four times as many again.

    uv run tune.py          # writes tuned.json, which load() reads
"""

import json
import time
from collections.abc import Callable
from pathlib import Path

import numpy as np

import evaluate
import strategies

RESULTS = Path(__file__).with_name("tuned.json")
ROUNDS = ((192, 100), (48, 400), (12, 1_600))  # settings, and the markets each plays
AT_ONCE = 4_800  # games
AHEAD = (1, 2, 3, 5, 8)  # seconds, for the forecast
FITTED = evaluate.TRAINING[-2_000:]  # the markets the forecast's weights are fitted on, which the AI never reaches

Settings = dict[str, np.ndarray]


def spaces(rng: np.random.Generator) -> dict[type, Callable[[int], Settings]]:
    """For each strategy, a function that draws settings at random."""

    def spread(low: float, high: float, count: int) -> np.ndarray:  # evenly over its orders of magnitude
        return np.exp(rng.uniform(np.log(low), np.log(high), count))

    def pick(options, count: int) -> np.ndarray:
        return np.asarray(options)[rng.integers(len(options), size=count)]

    weights = np.stack([strategies.LinearForecast.fit(FITTED, ahead) for ahead in AHEAD])
    small, large = (100, 200, 300, 500, 1_000), (300, 500, 1_000, 2_000)
    return {
        strategies.SimpleMaker: lambda n: {
            "distance": spread(0.5, 60, n),
            "shift": rng.uniform(0, 40, n),
            "size": pick(small, n),
        },
        strategies.AvellanedaStoikov: lambda n: {
            "gamma": spread(1e-6, 1e-1, n),
            "kappa": spread(3e-3, 10, n),
            "size": pick(small, n),
        },
        strategies.OneLineRule: lambda n: {
            "threshold": rng.uniform(0, 1, n),
            "through": pick((0, 1, 2, 5), n),
            "size": pick(large, n),
        },
        strategies.LinearForecast: lambda n: {
            "threshold": rng.uniform(0, 6, n),
            "through": pick((0, 1, 2, 5), n),
            "size": pick(large, n),
            "weights": pick(weights, n),
        },
    }


def scores(strategy: type, settings: Settings, seeds: range) -> np.ndarray:
    """What each setting makes on average, all of them on the same markets."""
    count, at_once = len(settings["size"]), AT_ONCE // len(seeds)
    means = []
    for first in range(0, count, at_once):
        some = {name: values[first : first + at_once] for name, values in settings.items()}
        each_game = {name: np.repeat(values, len(seeds), axis=0) for name, values in some.items()}
        profits = evaluate.play(strategy(**each_game), list(seeds) * len(some["size"]))
        means.append(profits.reshape(-1, len(seeds)).mean(1))
    return np.concatenate(means)


def tune(strategy: type, draw: Callable[[int], Settings]) -> tuple[Settings, float]:
    """The best settings found, and what they made on the last round's markets."""
    settings, first = draw(ROUNDS[0][0]), evaluate.TUNING.start
    for (_, markets), keep in zip(ROUNDS, [count for count, _ in ROUNDS[1:]] + [1]):
        means = scores(strategy, settings, range(first, first + markets))
        best = np.argsort(-means)[:keep]
        settings = {name: values[best] for name, values in settings.items()}
        first += markets  # the next round's are new, so luck in this one doesn't carry over
    return {name: values[0] for name, values in settings.items()}, means[best[0]]


def load() -> dict[str, evaluate.Strategy]:
    """The tuned strategies by name."""
    return {
        name: getattr(strategies, name)(**{key: np.asarray(value)[()] for key, value in tuned["settings"].items()})
        for name, tuned in json.loads(RESULTS.read_text()).items()
    }


def main() -> None:
    tuned = {}
    for strategy, draw in spaces(np.random.default_rng(1)).items():
        start = time.perf_counter()
        settings, mean = tune(strategy, draw)
        plain = {name: value.tolist() for name, value in settings.items()}
        tuned[strategy.__name__] = {"settings": plain, "tuning_mean": round(mean, 2)}
        shown = ", ".join(f"{name} {value:.4g}" for name, value in settings.items() if name != "weights")
        took = time.perf_counter() - start
        print(f"{strategy.__name__:18} ${mean:6.0f} a game with {shown}  ({took:.0f} s)", flush=True)
    RESULTS.write_text(json.dumps(tuned, indent=2) + "\n")


if __name__ == "__main__":
    main()
