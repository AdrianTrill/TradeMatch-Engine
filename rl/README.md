# Training the AI

This folder trains the AI for [duels](../README.md#duels) and measures how good it is. It is a small neural network that learns by playing, with PPO, a standard reinforcement learning algorithm, written out in one file. Everything runs on a laptop's CPU: the C++ engine plays hundreds of three-minute markets a second, and Python only decides what to do in them.

| File | What it does |
| --- | --- |
| [ppo.py](ppo.py) | The network and how it learns |
| [strategies.py](strategies.py) | What it is measured against: a simple market maker, the Avellaneda-Stoikov formula, a one-line rule, and a linear forecast |
| [tune.py](tune.py) | Finds the best settings for each of those, with the same budget |
| [export.py](export.py) | Writes the AI's three levels into the engine |
| [final.py](final.py) | The final test, which runs once |
| [evaluate.py](evaluate.py), [compare.py](compare.py) | Which markets are for what, how strategies play and are compared, and a comparison for while the work goes on |

```bash
cd rl
uv sync                                     # Python 3.12, PyTorch, NumPy, and the engine, built from this repository
uv run ppo.py runs/full --rounds 1000       # trains on a million games, and says how it is doing
uv run tune.py                              # finds the others' settings, and writes tuned.json
uv run compare.py runs/full                 # the AI and the others, side by side
uv run export.py runs/full 48 64 92000      # Easy, Medium, and Hard, into src/duel_levels.cpp
uv run final.py                             # shows the final test's result
uv run pytest
```

## What the AI sees and does

Once a second it reads what a player sees: ten levels of the order book on each side, how the price moved over the last 30 seconds, its own quotes and position, and the time left. It never sees the simulator's hidden fair value, in training or in play.

It then makes one of 34 choices: wait, buy or sell 200 to 2,000 shares at once, or quote 1,000 shares on either side or both, from a tick inside the best price to five ticks behind it. What it reads, what it can choose, and the network itself are defined in C++ ([duel_policy.hpp](../include/tradematch/duel_policy.hpp)), with only arithmetic that every platform rounds alike, so it makes the same moves in the browser, in the tests, and wherever a score is checked. Its 8,650 weights are 16-bit numbers inside the engine, and a decision takes about 3 microseconds.

The network reads each market twice with the same weights, once as a buyer and once as a seller, whose view is the exact mirror image. That halves what there is to learn, and means it can't pick up a habit of buying from markets that happened to rise.

## How it learns

Its reward each second is the change in its account's value, less a penalty for holding a large position: $2 a second for 1,000 shares, and a quarter of that for 500. It plays 1,024 new markets a round, from both seats, and learns from the 369,000 moves it made there. What follows a move counts for less the later it comes, by 10% a second, since the book says little about what happens much later.

The design was settled in about 30 trial runs of 20,000 to 77,000 games, scored on the same 2,000 tuning markets. Two runs that differ only in their random seed can end up $30 apart, so only the larger differences mean anything:

| Change | Effect on its profit a game |
| --- | ---: |
| Quotes of 1,000 shares instead of 300 | +82 ± 10 |
| No penalty for a large position, in runs of 20,000 games | -72 ± 11 |
| Twice the penalty | -44 ± 6 |
| No quotes at all, in runs of 77,000 games | about -140 |
| A third of the exploration (entropy) | -53 ± 6 |
| A network twice as wide | +4 ± 5 |

## Its three levels

They are one training run's network at three points: after 48 and 64 of the small steps in which it learns from its first 1,024 games, and at the end, after 92,000. It gets good quickly, so the beginners have to be caught early. They were chosen by playing them against rough stand-ins for visitors, who act every few seconds on what the screen showed a second before. Real visitors will differ:

| | Easy | Medium | Hard |
| --- | ---: | ---: | ---: |
| Dollars it makes alone, on 1,000 tuning markets | 485 | 948 | 2,168 |
| Someone who does nothing ends ahead of it | 25% | 6% | 0% |
| Someone who follows the trend | 35% | 10% | 0% |
| Someone who reads the best prices every 4 seconds | 45% | 26% | 1% |

## What it is measured against

- **Nothing**: a side that never trades keeps its $100,000, which is harder to beat than it sounds.
- **A simple market maker**, which rests a bid and an ask the same distance from the middle price.
- **The Avellaneda-Stoikov formula**, the standard one for making a market, which also weighs its position, the time left, and how much the price moves.
- **A one-line rule**, which buys when the best bid is much larger than the best ask, and sells when it is much smaller.
- **A linear forecast**: an ordinary regression that predicts the price from the shape of the whole book, and trades when the prediction is far enough from the current price.

The last two are there because the formula alone would be too easy. Market makers in this simulator never trade through old orders, so after the fair value moves, those orders have to be used up before the price can follow, and until then the book shows where it is heading. Anyone can see that, and the formula ignores it.

Each one's settings are the best of 768 drawn at random, over 307,000 games. For comparison, the AI's design took about 1.3 million games of trials, and its training another million.

## Which markets are for what

| Seeds | Use |
| --- | --- |
| 0 to 499,999,999 | Training. A run plays each market once |
| 500,000,000 to 500,009,999 | Tuning: every setting is chosen on these, the AI's included |
| 600,000,000 to 600,009,999 | Progress reports, while the work went on |
| 900,000,000 to 900,009,999 | The final test, run once |

Strategies are compared in pairs, on the same markets. What a market does to both then cancels out, and a difference that would take tens of thousands of separate games to see shows up in two thousand.

## The final test

It hasn't been run yet. The AI, its levels, and the others' settings are committed first, so that nothing can be changed after seeing how it went.

