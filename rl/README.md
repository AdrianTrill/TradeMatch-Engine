# Training the AI

This folder trains the AI for [duels](../README.md#duels) and measures how good it is. It is a small neural network that learns by playing, with PPO, a standard reinforcement learning algorithm, written out in one file. Everything runs on a laptop's CPU: the C++ engine plays hundreds of three-minute markets a second, and Python only decides what to do in them.

| File | What it does |
| --- | --- |
| [ppo.py](ppo.py) | The network and how it learns |
| [strategies.py](strategies.py) | What it is measured against: a simple market maker, the Avellaneda-Stoikov formula, a one-line rule, and a linear forecast |
| [tune.py](tune.py) | Finds the best settings for each of those, with the same budget |
| [evaluate.py](evaluate.py) | Which markets are for what, and how strategies play and are compared |
| [compare.py](compare.py) | Puts the AI and the others side by side |

```bash
cd rl
uv sync                                # Python 3.12, PyTorch, NumPy, and the engine, built from this repository
uv run ppo.py runs/short --rounds 150  # trains, and says how it is doing every ten rounds
uv run tune.py                         # finds the others' settings, and writes tuned.json
uv run compare.py runs/short           # the table below
uv run pytest
```

## What the AI sees and does

Once a second it reads what a player sees: ten levels of the order book on each side, how the price moved over the last 30 seconds, its own quotes and position, and the time left. It never sees the simulator's hidden fair value, in training or in play.

It then makes one of 34 choices: wait, buy or sell 200 to 2,000 shares at once, or quote 300 shares on either side or both, from a tick inside the best price to five ticks behind it. What it reads and what it can choose are defined once, in C++ ([duel_policy.hpp](../include/tradematch/duel_policy.hpp)), so training and the game can't disagree about them.

The network reads each market twice with the same weights, once as a buyer and once as a seller, whose view is the exact mirror image. That halves what there is to learn, and means it can't pick up a habit of buying from markets that happened to rise.

## How it learns

Its reward each second is the change in its account's value, less a penalty for holding a large position: $2 a second for 1,000 shares, and a quarter of that for 500. The penalty costs it nothing. In short trial runs, the AI made about $70 more a game with it than without, while holding a third fewer shares.

It plays 512 new markets a round, from both seats, and learns from the 184,000 moves it made there. What follows a move counts for less the later it comes, by 5% a second, since the book says little about what happens much later.

## What it is measured against

- **Nothing**: a side that never trades keeps its $100,000, which is harder to beat than it sounds.
- **A simple market maker**, which rests a bid and an ask the same distance from the middle price.
- **The Avellaneda-Stoikov formula**, the standard one for making a market, which also weighs its position, the time left, and how much the price moves.
- **A one-line rule**, which buys when the best bid is much larger than the best ask, and sells when it is much smaller.
- **A linear forecast**: an ordinary regression that predicts the price from the shape of the whole book, and trades when the prediction is far enough from the current price.

The last two are there because the formula alone would be too easy. Market makers in this simulator never trade through old orders, so after the fair value moves, those orders have to be used up before the price can follow, and until then the book shows where it is heading. Anyone can see that, and the formula ignores it.

## Results so far

A short run: 150 rounds, or 77,000 games, which took 18 minutes on an Apple M4 that was busy with other work. These are 2,000 progress markets that no strategy was trained or tuned on, in dollars a game, with 95% confidence intervals. In the last two columns, the AI is compared with each of the others on the same markets, then plays against each in one market.

| | Alone in the market | The AI makes more by | The AI wins |
| --- | ---: | ---: | ---: |
| **The AI** | **2,001 ± 29** | | |
| Nothing | 0 | 2,001 ± 29 | 100% |
| Simple market maker | 0 ± 1 | 2,001 ± 29 | 100% |
| Avellaneda-Stoikov | 1 ± 2 | 2,000 ± 29 | 100% |
| One-line rule | 1,461 ± 31 | 540 ± 17 | 94% |
| Linear forecast | 1,766 ± 32 | 235 ± 15 | 76% |

It isn't one lucky run: a second one, trained from another seed on other markets, came out 222 ± 15 ahead of the forecast. Training levels off, though. The AI was at $1,784 on the tuning markets after 10 rounds, $1,920 after 40, and $1,993 after 100, against $2,001 at the end.

**The formula ends up doing nothing, and that is its best.** Resting orders once a second loses money in this market, at every distance tried: $990 a game at the best prices, $177 ten ticks behind them, and $19 at thirty. A quote is stale for up to a second, and it fills mostly when the price is about to run through it: a share that a maker quoting a tick from the middle gets is worth 3.5 cents less five seconds later. So the best settings of the formula and of the simple maker quote 60 to 70 ticks away, where nothing reaches them.

**What the AI does differently.** It takes when the book leans, as the forecast does, but about 40% of the 49,000 shares its position changes by in a game come from seconds in which it only rests orders, which it places where and when they pay. It also holds 540 shares on average, against the forecast's 970, so it makes more with about half as much at stake.

## Limits

- **The edge is this simulator's.** The book gives the price away for seconds because no one here picks off old orders. In real markets, someone does so at once.
- **More work has gone into the AI than into its rivals so far**: about 500,000 games of trial runs, against 58,000 for tuning each of the others. That has to be evened out before the final test.
- Markets with other settings, such as more news or fewer market makers, are still to be tested.

## Which markets are for what

| Seeds | Use |
| --- | --- |
| 0 to 499,999,999 | Training. Each market is played once |
| 500,000,000 to 500,009,999 | Tuning: every setting is chosen on these, the AI's included |
| 600,000,000 to 600,009,999 | Progress reports, such as the table below |
| 900,000,000 to 900,009,999 | The final test, which will be run once |

Strategies are compared in pairs, on the same markets. What a market does to both then cancels out, and a difference that would take tens of thousands of separate games to see shows up in two thousand.
