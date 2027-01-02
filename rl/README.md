# Training the AI

This folder trains the AI for [duels](../README.md#duels) and measures how good it is. It is a small neural network that learns by playing, with PPO, a standard reinforcement learning algorithm, written out in one file. Everything runs on a laptop's CPU: the C++ engine plays hundreds of three-minute markets a second, and Python only decides what to do in them.

| File | What it does |
| --- | --- |
| [ppo.py](ppo.py) | The network and how it learns |
| [strategies.py](strategies.py) | What it is measured against: a simple market maker, the Avellaneda-Stoikov formula, a one-line rule, and a linear forecast |
| [tune.py](tune.py) | Finds the best settings for each of those, with the same budget |
| [people.py](people.py) | Stand-ins for the people who will play it, to set its levels and to find out what helps a beginner |
| [export.py](export.py) | Writes the AI's three levels into the engine |
| [final.py](final.py) | The final test, which runs once |
| [evaluate.py](evaluate.py), [compare.py](compare.py) | Which markets are for what, how strategies play and are compared, and a comparison for while the work goes on |

```bash
cd rl
uv sync                                     # Python 3.12, PyTorch, NumPy, and the engine, built from this repository
uv run ppo.py runs/full --rounds 1000       # trains on a million games, and says how it is doing
uv run tune.py                              # finds the others' settings, and writes tuned.json
uv run compare.py runs/full                 # the AI and the others, side by side
uv run export.py runs/full 11 48 92000      # Easy, Medium, and Hard, into src/duel_levels.cpp
uv run people.py                            # how often simple habits beat each level
uv run final.py                             # shows the final test's result
uv run pytest
```

## What the AI sees and does

Once a second it reads what a player sees: ten levels of the order book on each side, how the price moved over the last 30 seconds, its own quotes and position, and the time left. It never sees the simulator's hidden fair value, in training or in play.

It then makes one of 34 choices: wait, buy or sell 200 to 2,000 shares at once, or quote 1,000 shares on either side or both, from a tick inside the best price to five ticks behind it. What it reads, what it can choose, and the network itself are defined in C++ ([duel_policy.hpp](../include/tradematch/duel_policy.hpp)), with only arithmetic that every platform rounds alike, so it makes the same moves in the browser, in the tests, and wherever a score is checked. Its 8,650 weights are 16-bit numbers inside the engine, and a decision takes about 3 microseconds.

**Its moves take half a second to arrive**, as every program's do here, because that is about what a person needs to see something and press a key. In the first version of the game they arrived at once. That turned out to be worth more than anything the AI had learned: see [what speed was worth](#what-speed-was-worth).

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

Those runs were played in the first version of the game, where moves arrived at once. With the half second, seven more runs of 79,000 games tried the design again: what comes later counting 5% less a second instead of 10%, a half and a quarter of the penalty, learning to predict the price on the side, and other random seeds. They all ended between $1,422 and $1,489, no further apart than two seeds are, so the design stayed.

## Its three levels

They are one training run's network at three points: after 11 and 48 of the small steps in which it learns from its first 1,024 games, and at the end, after 92,000. After 11 steps it trades about 20 times a game, and badly. By the 14th it has learned that not trading at all is better, and only around the 40th does it start to make money.

Which steps to take was decided by [people.py](people.py), which plays simple habits against the AI as a person would: looking at the market every few seconds, and acting a second and a half after each look. This is how often each ends ahead of it, in 2,000 tuning markets they trade in together:

| | Makes alone, in dollars a game | Easy | Medium | Hard |
| --- | ---: | ---: | ---: | ---: |
| *The AI* | | *-272* | *457* | *1,495* |
| Does nothing | 0 | 62% | 24% | 0% |
| Guesses every 10 seconds, with 500 shares | -67 | 59% | 25% | 0% |
| Trusts the whole order book | -325 | 50% | 24% | 3% |
| Trusts the sizes at the best prices | 256 | 66% | 42% | 4% |
| Follows the trend, with 500 shares | 296 | 71% | 39% | 0% |
| Follows the trend | 526 | 76% | 53% | 9% |

These habits, some with other amounts or a longer look back, also play the day's market in the browser, as the computer's players on [its leaderboard](../leaderboard/README.md).

So a beginner should win most games against Easy, and someone who reads the market well about every other game against Medium. Real people will differ. In the first version of the game Easy made $480 a game, none of the habits tried against it won even half the time, and it proved too hard for a beginner.

## What helps a person

The same habits, each alone in the market, say what to tell a beginner:

- **Going the way the price went for the last five seconds pays best**, and it is easy to see. It is no sure thing: over the next five seconds the price goes on the same way 56% of the time, and turns back 41%. On Easy, the page points it out, and says so.
- **Comparing the sizes at the two best prices** pays half as much. A program that reacted at once made $1,437 a game with it, but most of that is gone by the time a hand has acted.
- **Believing what the whole order book seems to say loses money.** Just before the price rises by four ticks or more, the best bid holds one and a half times as many shares as the best offer, but behind them there are fewer shares bid for than offered. Market makers who would pay more than the best offer can't bid through it, so their bids pile up at the best price and leave the ones behind it thin. The page used to sum the book up in a bar, which so pointed the wrong way. The duel leaves it out.

## What it is measured against

- **Nothing**: a side that never trades keeps its $100,000, which is harder to beat than it sounds.
- **A simple market maker**, which rests a bid and an ask the same distance from the middle price.
- **The Avellaneda-Stoikov formula**, the standard one for making a market, which also weighs its position, the time left, and how much the price moves.
- **A one-line rule**, which buys when the best bid is much larger than the best ask, and sells when it is much smaller.
- **A linear forecast**: an ordinary regression that predicts the price from the shape of the whole book, and trades when the prediction is far enough from the current price.

The last two are there because the formula alone would be too easy. Market makers in this simulator never trade through old orders, so after the fair value moves, those orders have to be used up before the price can follow, and until then the book shows where it is heading. Anyone can see that, and the formula ignores it.

Each one's settings are the best of 768 drawn at random, over 307,000 games, and were found again when moves began to take half a second. For comparison, the AI's design took about 1.9 million games of trials, and its training another million.

## Which markets are for what

| Seeds | Use |
| --- | --- |
| 0 to 499,999,999 | Training. A run plays each market once |
| 500,000,000 to 500,009,999 | Tuning: every setting is chosen on these, the AI's included |
| 600,000,000 to 600,009,999 | Progress reports, while the work went on |
| 900,000,000 to 900,009,999 | The final test of the first version of the game, run once |
| 910,000,000 to 910,009,999 | The final test of this one, run once |

Strategies are compared in pairs, on the same markets. What a market does to both then cancels out, and a difference that would take tens of thousands of separate games to see shows up in two thousand.

## The final test

10,000 markets that nothing had been chosen by, played once. The AI, its levels, and the others' settings were committed first ([accc0bb](https://github.com/AdrianTrill/TradeMatch-Engine/commit/accc0bb)), so that nothing could be changed after seeing how it went. Everything is in dollars a game, with 95% confidence intervals. "Hard makes more by" compares two strategies on the same markets, each alone in them. "Hard wins" is how often it ends ahead when they play each other in one market, from both seats:

| | Alone in the market | Hard makes more by | Hard wins |
| --- | ---: | ---: | ---: |
| **Hard** | **1,495 ± 12** | | |
| Medium | 482 ± 14 | | |
| Easy | -258 ± 18 | | |
| Nothing | 0 | 1,495 ± 12 | 100% |
| Simple market maker | -1 ± 0 | 1,495 ± 12 | 100% |
| Avellaneda-Stoikov formula | 0 ± 0 | 1,495 ± 12 | 100% |
| One-line rule | 819 ± 14 | 676 ± 10 | 91% |
| Linear forecast | 1,436 ± 14 | **58 ± 9** | 56% |

**It beats everything here, but an ordinary regression only just.** What sets the two apart is how they get there, as measured on 2,000 of the progress markets. The AI holds 394 shares on average against the forecast's 961, and its results vary less from game to game, with a standard deviation of $611 against $738. It also trades twice as much: 42% of the 32,000 shares its position changes by in a game come from seconds in which it only rests orders, which the forecast never does.

**The formula ends up doing nothing, and that is its best.** Resting 300 shares a side once a second loses money in this market, at every distance tried: $1,342 a game a tick from the middle price, $342 at ten, and $49 at thirty. Such an order fills mostly when the price is about to run through it: a share that a maker quoting a tick from the middle gets is worth 3.7 cents less five seconds later. So the best settings of the formula and of the simple maker quote 57 ticks away or more, where next to nothing reaches them.

### Markets it had never seen

Nothing was adjusted for these, for anyone:

| Market | Hard | Linear forecast | One-line rule | Avellaneda-Stoikov | Hard's lead over the best of them |
| --- | ---: | ---: | ---: | ---: | ---: |
| The one it trained in | 1,495 ± 12 | 1,436 ± 14 | 819 ± 14 | 0 ± 0 | 58 ± 9 |
| Twice the volatility | 1,260 ± 15 | 1,425 ± 20 | 975 ± 18 | 0 ± 0 | **-165 ± 16** |
| Three times the news | 2,700 ± 18 | 2,712 ± 22 | 1,829 ± 21 | 0 ± 0 | -12 ± 14 |
| One market maker instead of four | 1,104 ± 11 | 1,054 ± 15 | -873 ± 14 | 138 ± 10 | 50 ± 12 |
| Old orders picked off at once | -20 ± 4 | -46 ± 18 | -522 ± 16 | 32 ± 4 | -52 ± 6 |

**It learned this market, not trading in general.** Where the price wanders twice as far, the regression makes more than it does, and with three times the news they are level. Where somebody picks off old orders at once, as in real markets, the book no longer gives away where the price is heading, and nobody makes more than $32 a game.

### What speed was worth

In the first version of the game, every move reached the market the moment its maker had looked. The AI was trained, its rivals tuned, and all of them tested for that too, in the same way on 10,000 other markets ([the results then](https://github.com/AdrianTrill/TradeMatch-Engine/blob/8309016/rl/README.md#the-final-test)):

| | Moves arrive at once | Half a second later |
| --- | ---: | ---: |
| Hard | 2,142 ± 13 | 1,495 ± 12 |
| Linear forecast | 1,738 ± 14 | 1,436 ± 14 |
| One-line rule | 1,437 ± 13 | 819 ± 14 |
| Hard's lead over the forecast | 404 ± 8 | 58 ± 9 |

Most of the AI's lead was in acting sooner than anyone could, not in deciding better. The first version held both sides to one move a second and took that for fair, until this was measured.

## Limits

- **Its lead is small, and it is this simulator's**, as the tables show. The duel keeps the market without anyone picking off old orders because a game in the other one would be luck.
- **There are no fees.** At 0.3 cents a share, for example, the AI's trading would cost it about $96 a game and the forecast's about $45, which would take most of its lead.
- **The strongest rival is simple.** A network of the AI's size that was trained only to predict the price, and traded by a rule as the forecast is, made no more than the regression. But that was tried once, in passing.
- **Half a second is a guess** at how long a person takes. Someone quicker meets a slower AI than they are, and the other way around.
- **People have hardly played it yet.** The habits that the levels were chosen with are guesses too.
