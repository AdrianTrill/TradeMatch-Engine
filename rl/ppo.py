"""Teaches a small network to duel with PPO, proximal policy optimization (Schulman et al., 2017).

Each round, the network plays a batch of markets it has never seen, from both seats. It then works out how much better
each move went than it expected, and makes the ones that went better a little more likely. It reads only what a player
sees: the simulator's fair value is out of its reach here too.

    uv run ppo.py runs/short --rounds 40        # writes trader.pt, and log.jsonl with a line for each check
"""

import argparse
import json
import time
from pathlib import Path

import numpy as np
import torch
from torch import nn

import evaluate
import tradematch as tm

GAMES = 512  # a round
EPOCHS, MINIBATCH = 4, 16_384  # how often a round's moves are learned from, and how many at a time
RATE = 1e-3  # of learning, falling steadily to 0
GAMMA, LAMBDA = 0.95, 0.9  # what comes a second later counts for 5% less, so that a move is judged by what soon follows
CLIP = 0.2  # a move's chance may change by this share in a round, and no more
ENTROPY = 0.01  # the reward for keeping its options open
PENALTY = 2.0  # dollars a second for holding 1,000 shares, and a quarter of that for half as many
UNIT = 20.0  # dollars that count as 1, about what a second changes
HIDDEN = 64


def layers(outputs: int) -> nn.Sequential:
    last = nn.Linear(HIDDEN, outputs)
    with torch.no_grad():
        last.weight.mul_(0.01)  # it starts out with no opinion
    return nn.Sequential(nn.Linear(tm.DUEL_INPUTS, HIDDEN), nn.ReLU(), nn.Linear(HIDDEN, HIDDEN), nn.ReLU(), last)


class Trader(nn.Module):
    """Two small networks: the policy scores every choice, and is all that plays; the critic says how well things stand.

    Both read a market twice with the same weights, as a buyer and as a seller, so neither side can become a habit.
    """

    def __init__(self):
        super().__init__()
        self.parts = [1, len(tm.DUEL_SIZES), 1 + len(tm.DUEL_QUOTES)]
        self.policy, self.critic = layers(sum(self.parts)), layers(1)

    def scores(self, inputs: torch.Tensor) -> torch.Tensor:
        """The score of each choice, in the order of tm.duel_moves(): wait, buy, sell, or quote a bid with an ask."""
        wait, trade, quote = self.policy(inputs).split(self.parts, -1)  # each from the buyer's side, then the seller's
        pairs = quote[..., 0, :, None] + quote[..., 1, None, :]
        return torch.cat([wait.sum(-2), trade.flatten(-2), pairs.flatten(-2)], -1)

    def worth(self, inputs: torch.Tensor) -> torch.Tensor:
        """The rewards it expects from here on."""
        return self.critic(inputs).sum((-2, -1))

    def play(self, seen: np.ndarray, moves: np.ndarray) -> None:
        """Plays for real, as an evaluate.Strategy: always the choice it scores highest."""
        with torch.no_grad():
            choices = self.scores(torch.from_numpy(tm.duel_inputs(seen))).argmax(-1)
        moves[:] = tm.duel_moves(choices.numpy(), seen)


def advantages(rewards: torch.Tensor, worths: torch.Tensor) -> torch.Tensor:
    """How much better each move went than expected: generalized advantage estimation (Schulman et al., 2016)."""
    result, later = torch.zeros_like(rewards), torch.zeros_like(rewards[0])
    for second in reversed(range(len(rewards))):
        after = worths[second + 1] if second + 1 < len(rewards) else 0.0  # the closing price settles everything
        later = rewards[second] + GAMMA * after - worths[second] + GAMMA * LAMBDA * later
        result[second] = later
    return result


def play_round(trader: Trader, batch: tm.DuelBatch, seeds: range) -> tuple[dict[str, torch.Tensor], np.ndarray]:
    """Plays every seed's market from both seats, trying choices as often as the scores suggest.

    Returns what there is to learn from, and the dollars each seat made.
    """
    batch.reset(seeds)
    values, steps = batch.values.copy(), []
    while not batch.finished:
        inputs = torch.from_numpy(tm.duel_inputs(batch.observations))
        with torch.no_grad():
            chances = torch.distributions.Categorical(logits=trader.scores(inputs))
            choices, worth = chances.sample(), trader.worth(inputs)
        batch.moves[:] = tm.duel_moves(choices.numpy(), batch.observations)
        batch.step()
        held = batch.observations["account"]["position"] / 1000
        rewards = ((batch.values - values) / 100 - PENALTY * held**2) / UNIT
        values = batch.values.copy()
        steps.append((inputs, choices, chances.log_prob(choices), worth, torch.from_numpy(rewards).float()))
    inputs, choices, log_chances, worths, rewards = (torch.stack(part) for part in zip(*steps))
    better = advantages(rewards, worths)
    played = {"inputs": inputs, "choices": choices, "log_chances": log_chances, "better": better}
    played["returns"] = better + worths
    return {name: part.flatten(0, 2) for name, part in played.items()}, (values - evaluate.START) / 100


def improve(trader: Trader, optimizer: torch.optim.Optimizer, played: dict[str, torch.Tensor]) -> dict[str, float]:
    """Learns from a round's moves, and returns how open-minded the trader still is and how far it moved."""
    for _ in range(EPOCHS):
        for some in torch.randperm(len(played["choices"])).split(MINIBATCH):
            inputs, choices, old, better, returns = (part[some] for part in played.values())
            chances = torch.distributions.Categorical(logits=trader.scores(inputs))
            change = (chances.log_prob(choices) - old).exp()
            better = (better - better.mean()) / (better.std() + 1e-8)
            gain = torch.min(change * better, change.clamp(1 - CLIP, 1 + CLIP) * better).mean()
            error = (trader.worth(inputs) - returns).pow(2).mean()
            entropy = chances.entropy().mean()
            optimizer.zero_grad()
            (error / 2 - gain - ENTROPY * entropy).backward()
            nn.utils.clip_grad_norm_(trader.parameters(), 0.5)
            optimizer.step()
    return {"entropy": entropy.item(), "change": (change - 1).abs().mean().item()}


def train(folder: Path, rounds: int, seed: int, games: int = GAMES, check_every: int = 10, **market) -> Trader:
    torch.manual_seed(seed)
    trader, batch = Trader(), tm.DuelBatch(games, **market)
    optimizer = torch.optim.Adam(trader.parameters(), lr=RATE, eps=1e-5)
    first, start = seed * 50_000_000, time.perf_counter()
    assert first + rounds * games <= evaluate.TRAINING.stop - 2_000, "the last ones are the forecast's"
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / "log.jsonl").open("w") as log:
        for number in range(1, rounds + 1):
            optimizer.param_groups[0]["lr"] = RATE * (1 - (number - 1) / rounds)
            played, profits = play_round(trader, batch, range(first, first + games))
            first += games
            line = {"round": number, "games": number * games, "while_learning": profits.mean()}
            line |= improve(trader, optimizer, played)
            if number % check_every == 0 or number in (1, rounds):
                check = evaluate.play(trader.play, evaluate.TUNING[:2_000], **market)
                line["tuning"], line["margin"] = evaluate.mean_and_margin(check)
                line["seconds"] = time.perf_counter() - start
                print(
                    "round {round:4}  {games:9,} games  {seconds:6,.0f} s   ${tuning:5,.0f} ± {margin:.0f} on the "
                    "tuning markets   ${while_learning:5,.0f} while learning   entropy {entropy:.2f}".format(**line),
                    flush=True,
                )
                torch.save(trader.state_dict(), folder / "trader.pt")
            log.write(json.dumps({name: round(float(value), 4) for name, value in line.items()}) + "\n")
    return trader


def load(folder: Path) -> Trader:
    trader = Trader()
    trader.load_state_dict(torch.load(folder / "trader.pt", weights_only=True))
    return trader


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("folder", type=Path)
    parser.add_argument("--rounds", type=int, default=40)
    parser.add_argument("--seed", type=int, default=1)
    options = parser.parse_args()
    train(options.folder, options.rounds, options.seed)
