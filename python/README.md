# TradeMatch Engine for Python

Python bindings for [TradeMatch Engine](https://github.com/AdrianTrill/TradeMatch-Engine), a C++20 price-time-priority
order matching engine. They cover the order book itself, the engine's agent-based market simulator, and replay of
NASDAQ TotalView-ITCH 5.0 files. Prices are integer ticks: cents in the simulator, and 1/10,000 of a dollar in ITCH.

```bash
pip install .            # from a clone of the repository; builds the C++ extension with CMake
pip install ".[test]"    # with pytest and NumPy, for python -m pytest
```

## The order book

```python
import tradematch as tm

book = tm.OrderBook()
book.submit(1, tm.Side.SELL, 100, 10_050)                         # rests: nothing to trade with
result = book.submit(2, tm.Side.BUY, 160, 10_050, time_in_force=tm.TimeInForce.IOC)
print(result.filled_quantity, result.trades)                       # 100 [Trade(100 @ 10050, buy=2, sell=1)]

book.submit(3, tm.Side.SELL, 300, 10_060, display_quantity=100)   # an iceberg showing 100 at a time
print(book.depth(5))                                               # ([], [(10060, 100, 1)])
```

Every order type and rule of the engine is there: market, stop, and stop-limit orders, IOC, FOK, and DAY time in
force, post-only orders, icebergs, self-trade prevention, replaces that keep their place in the queue, and call
auctions (`begin_auction()`, `indicative_auction()`, `uncross()`).

## The market simulator

```python
import pandas as pd

simulator = tm.MarketSimulator(seed=42, symbols=["ACME", "GLOBEX"], continuous_seconds=600)
simulator.run_day()                                    # an opening auction, ten minutes of trading, and a close
trades = pd.DataFrame(simulator.take_trades(),
                      columns=["time", "symbol", "price", "quantity", "aggressor", "buy_order_id", "sell_order_id"])
quotes = pd.DataFrame(simulator.take_quotes(),
                      columns=["time", "symbol", "phase", "bid", "bid_size", "ask", "ask_size", "fair"])
```

The simulator records every trade, with the side that took liquidity ('B', 'S', or 'X' for an auction) and the orders
on both sides. After every 10 ms step it records each symbol's top of book and the fair value the market makers quote
around, which the other agents can't see. A seed always replays the same market, and the numbers of market makers,
noise traders, momentum traders, and execution traders, the volatility, and the length of each part of the day are all
arguments, so experiments are a loop away. The execution traders (`execution_traders`, two by default) work large
parent orders of 3,000 to 30,000 shares in child orders of 100 or 200 shares, which makes order flow persistent, as
algorithms slicing large orders make it in real markets; `execution_traders=0` turns them off. `arbitrageurs=1` adds a
trader who takes the orders that fair value has passed; without one, those orders hold the price back, and the book
gives away where it is heading for some seconds. `step()`, `run()`, and `run_day()` release the GIL, so simulators in
separate threads run in parallel.

You can trade in it too. Your orders meet the agents' like any others, and only yours can be replaced or cancelled:

```python
simulator = tm.MarketSimulator(seed=42, random_streams=tm.RandomStreams.SEPARATE)
simulator.run(10.0)                                                      # past the opening auction
bid, _, ask, _ = simulator.top_of_book("ACME")
simulator.submit("ACME", tm.Side.BUY, 500, ask, time_in_force=tm.TimeInForce.IOC).filled_quantity
order = simulator.submit("ACME", tm.Side.BUY, 300, bid - 5)              # rests; the simulator picks its ID
simulator.replace("ACME", order.order_id, tm.Side.BUY, 200, bid - 5)     # a smaller order keeps its place in the queue
simulator.cancel("ACME", order.order_id)
```

By default one random generator drives the whole market, so a single order of yours changes everything random that comes
after it, the fair value included. With `random_streams=tm.RandomStreams.SEPARATE` the fair value and each agent have a
stream of their own, and the fair value takes the same path whatever you do. Compare strategies on the same seeds that
way: they meet the same market, so far fewer games tell them apart. Both options replay a seed exactly, as two
different markets.

## Duels

A duel is a three-minute game between two sides who trade one simulated market, starting with the same $100,000 and the
same limit of 1,000 shares long or short. `DuelBatch` plays many at once, on every core. Its arrays are NumPy views of
the engine's own memory, indexed by game and seat, so a program can read what every side sees and write every side's move
without a loop or a copy:

```python
import numpy as np

duels = tm.DuelBatch(1_024)
duels.reset(range(1_024))                                                # a seed for each game
seen, moves = duels.observations, duels.moves
while not duels.finished:
    moves["kind"] = tm.MoveKind.QUOTE                                    # both sides quote 200 shares at the best prices
    moves["bid_price"], moves["ask_price"] = seen["bid_prices"][..., 0], seen["ask_prices"][..., 0]
    moves["bid_quantity"] = moves["ask_quantity"] = 200
    duels.step()                                                         # a second of all 1,024 markets
profit = duels.values[:, tm.Seat.AI] - 10_000_000                        # in cents, at the closing price
```

An observation holds what a person at the same market would see: ten levels of the book, the last 30 seconds' middle
prices and aggressive volume, the side's own cash, shares, and quotes, and the seconds left. It never holds the fair
value. A move, of which each side makes at most one a second, holds, quotes a bid and an ask, or buys or sells up to a
quantity at a price or better. Quotes never take, and every order is cut to fit the position limit and brought within 5%
of the last trade's price. Results depend only on the seeds and the moves, not on the number of threads.

A move reaches the market half a second after it was made, since a person's would too. `DuelBatch(1_024, reaction_ms=0)`
plays without that delay.

The AI that visitors duel against is there too, at three levels, run by the engine as the game runs it:

```python
ai = tm.duel_ai(tm.DuelLevel.HARD)                                       # or EASY, or MEDIUM
duels.reset(range(1_024))
while not duels.finished:
    seen = duels.observations[:, tm.Seat.AI]
    duels.moves[:, tm.Seat.AI] = tm.duel_moves(ai.choices(seen), seen)
    duels.step()
print((duels.values[:, tm.Seat.AI] - 10_000_000).mean() / 100)           # dollars a game, against nobody
```

[rl/](https://github.com/AdrianTrill/TradeMatch-Engine/tree/main/rl) trains it and measures how good it is.

## ITCH replay

```python
replica = tm.ItchReplica("20191230.BX_ITCH_50", watch=["SPY"])
replica.advance("10:00")                          # every book as of 10:00
print(replica.top_of_book("SPY"), replica.depth("SPY", levels=5))
replica.advance("16:00")                          # carries on from 10:00
spy_trades = replica.take_trades()                # (time, symbol, price, shares, aggressor) for the watched stocks
replica.advance()                                 # to the end of the file
print(replica.stats["anomalies"], replica.stock_stats("SPY"))
```

NASDAQ publishes historical ITCH files at [emi.nasdaq.com/ITCH](https://emi.nasdaq.com/ITCH/). The replica rebuilds
every stock's book order by order, and counts any message that doesn't fit the book it applies to. Times are
nanoseconds since midnight, or strings such as `"10:00:30.5"`, and `tm.time_of_day()` converts the one to the other.
A trade's aggressor is the side opposite the displayed order it executes; trades with hidden orders ('?') and crosses
('X') don't show one.

The [market microstructure notebook](https://github.com/AdrianTrill/TradeMatch-Engine/blob/main/notebooks/market_microstructure.ipynb)
uses all of this to measure the spread, how queue imbalance predicts the next price move, how order flow persists, and
how trades move prices, in the simulator and on a real day of NASDAQ data.
