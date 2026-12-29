"""The strategies the AI is measured against, from doing nothing to a forecast by linear regression.

Each sees what the AI sees and moves as often. A setting may be one number, or an array with one for each game, which
tries many settings at once.
"""

from dataclasses import dataclass, field

import numpy as np

import tradematch as tm

# How far the middle price wanders: the variance of its change over 30 seconds, by the second, in ticks squared.
VARIANCE = 49.0

BUY, SELL, HOLD, QUOTE = tm.MoveKind.BUY, tm.MoveKind.SELL, tm.MoveKind.HOLD, tm.MoveKind.QUOTE


def rest(moves: np.ndarray, bid, ask, size) -> None:
    """Quotes the nearest whole prices no better than these. Prices are ticks, and a quote never takes."""
    moves["kind"] = QUOTE
    moves["bid_price"], moves["ask_price"] = np.floor(np.maximum(bid, 1)), np.ceil(np.maximum(ask, 1))
    moves["bid_quantity"] = moves["ask_quantity"] = size


def take(seen: np.ndarray, moves: np.ndarray, buy: np.ndarray, sell: np.ndarray, size, through) -> None:
    """Buys or sells at once, at prices up to `through` ticks worse than the best."""
    moves["kind"] = np.where(buy, BUY, np.where(sell, SELL, HOLD))
    moves["bid_price"] = seen["ask_prices"][:, 0] + through
    moves["ask_price"] = np.maximum(seen["bid_prices"][:, 0] - through, 1)
    moves["bid_quantity"] = moves["ask_quantity"] = size


def imbalance(seen: np.ndarray, levels: int = 1) -> np.ndarray:
    """How far the best levels of the book lean: 1 when all the shares there are bids, and -1 when all are asks."""
    bids = seen["bid_quantities"][:, :levels].sum(1, dtype=float)
    asks = seen["ask_quantities"][:, :levels].sum(1, dtype=float)
    return (bids - asks) / np.maximum(bids + asks, 1)


@dataclass(frozen=True)
class SimpleMaker:
    """Rests a bid and an ask the same distance from the middle price, both shifted against what it holds."""

    distance: float  # ticks
    shift: float  # ticks, when it holds all it may
    size: int

    def __call__(self, seen: np.ndarray, moves: np.ndarray) -> None:
        middle = seen["mids"][:, 0] - self.shift * seen["account"]["position"] / 1000
        rest(moves, middle - self.distance, middle + self.distance, self.size)


@dataclass(frozen=True)
class AvellanedaStoikov:
    """The standard formula for making a market (Avellaneda and Stoikov, 2008).

    It quotes around the price at which it doesn't mind what it holds, r = s - q γ σ² (T - t), at a total distance of
    γ σ² (T - t) + (2 / γ) ln(1 + γ / κ), with s the middle price, q its position in lots of 100 shares, and T - t the
    time left. γ is how much it dislikes risk, and κ how fast fills get rarer away from the middle price.
    """

    gamma: float
    kappa: float
    size: int

    def __call__(self, seen: np.ndarray, moves: np.ndarray) -> None:
        risk = self.gamma * VARIANCE * seen["seconds_left"]
        middle = seen["mids"][:, 0] - seen["account"]["position"] / 100 * risk
        distance = risk / 2 + np.log1p(self.gamma / self.kappa) / self.gamma
        rest(moves, middle - distance, middle + distance, self.size)


@dataclass(frozen=True)
class OneLineRule:
    """Buys when the best bid is much larger than the best ask, and sells when it is much smaller."""

    threshold: float
    through: int
    size: int

    def __call__(self, seen: np.ndarray, moves: np.ndarray) -> None:
        lean = imbalance(seen)
        take(seen, moves, lean > self.threshold, lean < -self.threshold, self.size, self.through)


def shape_of_the_book(seen: np.ndarray) -> np.ndarray:
    """What the forecast is a weighted sum of: 31 numbers that all change sign when buyers and sellers trade places."""
    middle = seen["mids"][:, :1]

    def squash(x, half):
        return x / (np.abs(x) + half)

    def level(side):
        sizes = seen[f"{side}_quantities"].astype(float)
        away = np.where(sizes > 0, squash(np.abs(seen[f"{side}_prices"] - middle), 5), 1)
        return np.concatenate([squash(sizes, 1000), away], 1)

    leans = np.stack([imbalance(seen, levels) for levels in (1, 2, 3, 10)], 1)
    moved = squash(middle - seen["mids"][:, [1, 2, 3, 5, 10, 20, 29]], 10)
    return np.concatenate([leans, level("bid") - level("ask"), moved], 1)


@dataclass(frozen=True)
class LinearForecast:
    """Forecasts the middle price some seconds ahead by linear regression, and trades when it is far enough away."""

    threshold: float  # ticks
    through: int
    size: int
    weights: np.ndarray = field(repr=False)

    def __call__(self, seen: np.ndarray, moves: np.ndarray) -> None:
        ticks = (shape_of_the_book(seen) * self.weights).sum(1)
        take(seen, moves, ticks > self.threshold, ticks < -self.threshold, self.size, self.through)

    @staticmethod
    def fit(seeds, ahead: int) -> np.ndarray:
        """The weights that best forecast the middle price `ahead` seconds on, in markets where neither side trades."""
        batch = tm.DuelBatch(len(seeds))
        batch.reset(seeds)
        shapes, middles = [], []
        while not batch.finished:
            seen = batch.observations[:, tm.Seat.AI]
            shapes.append(shape_of_the_book(seen))
            middles.append(seen["mids"][:, 0].copy())
            batch.step()
        shapes, middles = np.stack(shapes), np.stack(middles)
        change = middles[ahead:] - middles[:-ahead]
        return np.linalg.lstsq(shapes[:-ahead].reshape(change.size, -1), change.ravel(), rcond=None)[0]
