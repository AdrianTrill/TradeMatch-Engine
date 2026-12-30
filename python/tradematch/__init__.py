"""TradeMatch Engine from Python.

A price-time-priority order matching engine written in C++20, with its agent-based market simulator and NASDAQ
TotalView-ITCH 5.0 replay. Prices are integer ticks: cents in the simulator, and 1/10,000 of a dollar in ITCH.

    >>> import tradematch as tm
    >>> book = tm.OrderBook()
    >>> book.submit(1, tm.Side.SELL, 100, 10_050).rested
    True
    >>> [(trade.quantity, trade.price) for trade in book.submit(2, tm.Side.BUY, 60, 10_050).trades]
    [(60, 10050)]
"""

import enum
import os
import re

from ._tradematch import (
    DUEL_INPUTS,
    DUEL_QUOTES,
    DUEL_SIZES,
    DUEL_WEIGHTS,
    AuctionIndicative,
    AuctionResult,
    BookSnapshot,
    CancelResult,
    DuelBatch,
    DuelLevel,
    DuelPolicy,
    MarketSimulator,
    OrderBook,
    OrderRequest,
    OrderType,
    PriceLevel,
    RandomStreams,
    RejectReason,
    ReplaceResult,
    RestingOrder,
    SelfTradePrevention,
    Side,
    SubmitResult,
    TimeInForce,
    Trade,
    TradingPhase,
    duel_ai,
    duel_inputs,
    duel_moves,
)
from ._tradematch import ItchReplica as _ItchReplica

__version__ = "1.0.0"

__all__ = [
    "DUEL_INPUTS",
    "DUEL_QUOTES",
    "DUEL_SIZES",
    "DUEL_WEIGHTS",
    "AuctionIndicative",
    "AuctionResult",
    "BookSnapshot",
    "CancelResult",
    "DuelBatch",
    "DuelLevel",
    "DuelPolicy",
    "ItchReplica",
    "MarketSimulator",
    "MoveKind",
    "OrderBook",
    "OrderRequest",
    "OrderType",
    "PriceLevel",
    "RandomStreams",
    "RejectReason",
    "ReplaceResult",
    "RestingOrder",
    "Seat",
    "SelfTradePrevention",
    "Side",
    "SubmitResult",
    "TimeInForce",
    "Trade",
    "TradingPhase",
    "duel_ai",
    "duel_inputs",
    "duel_moves",
    "time_of_day",
]


class Seat(enum.IntEnum):
    """The two sides of a duel: the second index of a DuelBatch's arrays."""

    PLAYER = 0
    AI = 1


class MoveKind(enum.IntEnum):
    """What a seat does with its one move a second."""

    HOLD = 0  # leave the quotes as they are
    QUOTE = 1  # make these the resting bid and ask, where a quantity of 0 wants none
    BUY = 2  # take up to bid_quantity shares now, at bid_price or better
    SELL = 3  # take up to ask_quantity shares now, at ask_price or better


_TIME_OF_DAY = re.compile(r"([0-9]{1,2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,9}))?)?")


def time_of_day(text: str) -> int:
    """Nanoseconds since midnight for a time such as "10:00", "10:00:30", or "10:00:30.25".

    ITCH timestamps count from midnight. ItchReplica.advance() takes either form.
    """
    match = _TIME_OF_DAY.fullmatch(text)
    if not match or int(match[1]) > 23 or int(match[2]) > 59 or int(match[3] or 0) > 59:
        raise ValueError(f"expected a time of day such as 10:00, 10:00:30, or 10:00:30.25, not {text!r}")
    hours, minutes, seconds = int(match[1]), int(match[2]), int(match[3] or 0)
    nanoseconds = int((match[4] or "").ljust(9, "0"))
    return ((hours * 60 + minutes) * 60 + seconds) * 1_000_000_000 + nanoseconds


class ItchReplica(_ItchReplica):
    __doc__ = _ItchReplica.__doc__

    def __init__(self, path, watch=()):
        """Opens an ITCH 5.0 file, given as a str or os.PathLike, and records the trades of the stocks in `watch`."""
        super().__init__(os.fspath(path), list(watch))

    def advance(self, until=None):
        """Applies the file's messages up to the first one stamped after `until`, or to the end of the file.

        `until` is nanoseconds since midnight or a time of day such as "10:00". Returns how many messages it applied.
        """
        return super().advance(time_of_day(until) if isinstance(until, str) else until)
