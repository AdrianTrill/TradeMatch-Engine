import numpy as np
import pytest
import torch

import ppo
import tradematch as tm


def test_advantages_add_up_what_the_critic_did_not_expect():
    rewards, worths = torch.tensor([[1.0], [0.0], [2.0]]), torch.tensor([[0.5], [1.0], [1.5]])
    surprises = [1.0 + ppo.GAMMA * 1.0 - 0.5, 0.0 + ppo.GAMMA * 1.5 - 1.0, 2.0 - 1.5]  # nothing follows the close
    fade = ppo.GAMMA * ppo.LAMBDA
    last_two = [surprises[1] + fade * surprises[2], surprises[2]]
    expected = [surprises[0] + fade * last_two[0], *last_two]
    assert ppo.advantages(rewards, worths).flatten().tolist() == pytest.approx(expected)


def test_a_mirrored_market_swaps_buying_and_selling():
    torch.manual_seed(1)
    trader, inputs = ppo.Trader(), torch.randn(20, 2, tm.DUEL_INPUTS)
    sizes, quotes = len(tm.DUEL_SIZES), 1 + len(tm.DUEL_QUOTES)

    def parts(inputs):
        wait, buy, sell, pairs = trader.scores(inputs).split([1, sizes, sizes, quotes**2], 1)
        return wait, buy, sell, pairs.unflatten(1, (quotes, quotes))

    wait, buy, sell, pairs = parts(inputs)
    for one, other in zip((wait, sell, buy, pairs.transpose(1, 2)), parts(inputs.flip(1))):
        assert torch.allclose(one, other)
    assert torch.allclose(trader.worth(inputs), trader.worth(inputs.flip(1)))


def test_what_goes_better_than_expected_becomes_likelier():
    # A market in which buying the first size pays when the first input is positive, and selling it when it is negative,
    # which is the same thing to a seller. Only trying the choices can tell the trader so.
    torch.manual_seed(1)
    buy, sell = 1, 1 + len(tm.DUEL_SIZES)
    trader = ppo.Trader()
    optimizer = torch.optim.Adam(trader.parameters(), lr=3e-3)

    def markets(count):
        inputs = torch.randn(count, 2, tm.DUEL_INPUTS)
        inputs[:, 1, 0] = -inputs[:, 0, 0]
        return inputs, torch.where(inputs[:, 0, 0] > 0, buy, sell)

    for _ in range(60):
        inputs, right = markets(2_000)
        with torch.no_grad():
            chances = torch.distributions.Categorical(logits=trader.scores(inputs))
            choices, worths = chances.sample(), trader.worth(inputs)
        better = ppo.advantages((choices == right).float()[None], worths[None])[0]
        played = {"inputs": inputs, "choices": choices, "log_chances": chances.log_prob(choices), "better": better}
        ppo.improve(trader, optimizer, played | {"returns": better + worths})
    inputs, right = markets(2_000)
    assert (trader.scores(inputs).argmax(1) == right).float().mean() > 0.95


def test_training_is_repeatable_and_a_saved_trader_plays_the_same(tmp_path):
    first, again = (ppo.train(tmp_path / name, rounds=2, seed=3, games=8, check_every=5, seconds=5) for name in "ab")
    assert all(torch.equal(a, b) for a, b in zip(first.state_dict().values(), again.state_dict().values()))
    # Each round is one batch, learned from four times. The first round's steps are kept, and then every check.
    assert sorted(file.name for file in (tmp_path / "a").glob("*.pt")) == [f"step-{n:06}.pt" for n in (1, 2, 3, 4, 8)]
    batch = tm.DuelBatch(50, seconds=5)
    batch.reset(range(50))
    seen, moves, reloaded = (batch.observations[:, 0], *(np.zeros_like(batch.moves[:, 0]) for _ in range(2)))
    first.play(seen, moves)
    ppo.load(tmp_path / "a").play(seen, reloaded)
    assert (moves == reloaded).all()
    beginner = ppo.load(tmp_path / "a", 1)
    assert not torch.equal(beginner.policy[0].weight, first.policy[0].weight)
