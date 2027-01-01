"""Plays strategies on the same markets and compares what they earn, market by market."""

from collections.abc import Callable, Sequence

import numpy as np

import tradematch as tm

# Which markets are for what. Nothing is ever chosen by looking at a range further down this list.
TRAINING = range(0, 500_000_000)  # the AI learns on these, and each is played once
TUNING = range(500_000_000, 500_010_000)  # every strategy's settings are chosen on these, the AI's included
PROGRESS = range(600_000_000, 600_010_000)  # reports while the work goes on
SPENT = range(900_000_000, 900_010_000)  # the final test of an earlier game, in which moves arrived at once
FINAL_TEST = range(910_000_000, 910_010_000)  # played once, when everything is settled

START = 10_000_000  # the cents each side starts with
AT_ONCE = 1_000  # games, whose order books take about 0.7 GB: a laptop may have other things to do

# Fills in one seat's moves from what it sees: an observation and a move for each game.
Strategy = Callable[[np.ndarray, np.ndarray], None]


def hold(seen: np.ndarray, moves: np.ndarray) -> None:
    """Does nothing, and so ends with what it started with."""
    moves["kind"] = tm.MoveKind.HOLD


def play_both(ai: Strategy, player: Strategy, seeds: Sequence[int], **market) -> tuple[np.ndarray, np.ndarray]:
    """The dollars each seat's strategy makes in each seed's market.

    `market` changes the market itself, with DuelBatch's arguments, such as volatility=0.7.
    """
    if len(seeds) > AT_ONCE:
        parts = [play_both(ai, player, seeds[at : at + AT_ONCE], **market) for at in range(0, len(seeds), AT_ONCE)]
        return tuple(np.concatenate(seat) for seat in zip(*parts))
    batch = tm.DuelBatch(len(seeds), **market)
    batch.reset(seeds)
    while not batch.finished:
        for seat, strategy in ((tm.Seat.AI, ai), (tm.Seat.PLAYER, player)):
            strategy(batch.observations[:, seat], batch.moves[:, seat])
        batch.step()
    profits = (batch.values - START) / 100
    return profits[:, tm.Seat.AI], profits[:, tm.Seat.PLAYER]


def play(strategy: Strategy, seeds: Sequence[int], **market) -> np.ndarray:
    """The dollars a strategy makes in each seed's market with nobody in the other seat."""
    if strategy is hold:  # which there is no need to play out
        return np.zeros(len(seeds))
    return play_both(strategy, hold, seeds, **market)[0]


def mean_and_margin(profits: np.ndarray) -> tuple[float, float]:
    """The mean, and how far either side of it the 95% confidence interval reaches.

    Give it the difference between two strategies' profits on the same markets to compare them in pairs: what a market
    does to both then cancels out, and far fewer markets tell them apart.
    """
    return profits.mean(), 1.96 * profits.std(ddof=1) / np.sqrt(len(profits))
