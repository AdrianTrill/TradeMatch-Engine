import numpy as np
import pytest
import torch

import evaluate
import export
import ppo
import strategies
import tradematch as tm


@pytest.fixture(scope="module")
def seen():
    """What both seats see in 40 games of a minute, between two takers."""
    batch, moments = tm.DuelBatch(40, seconds=60), []
    batch.reset(evaluate.TRAINING[-40:])
    while not batch.finished:
        moments.append(batch.observations.copy())
        for seat, threshold in ((0, 0.3), (1, 0.8)):
            strategies.OneLineRule(threshold, 1, 700)(batch.observations[:, seat], batch.moves[:, seat])
        batch.step()
    return np.stack(moments)


@pytest.fixture(scope="module")
def trader(seen):
    """An untrained trader with strong opinions that depend on what it sees, so that it makes every kind of choice."""
    torch.manual_seed(1)
    trader = ppo.Trader()
    with torch.no_grad():
        last = trader.policy[-1]
        last.weight.mul_(300)
        last.bias.sub_(trader.policy(torch.from_numpy(tm.duel_inputs(seen))).mean((0, 1, 2, 3)))
        for part in trader.policy.parameters():  # what the engine holds exactly, so only the arithmetic differs
            part.copy_((part / export.STEP).round() * export.STEP)
    return trader


def test_the_engine_scores_and_chooses_as_pytorch_does(trader, seen):
    policy = tm.DuelPolicy(export.weights(trader))
    with torch.no_grad():
        scores = trader.scores(torch.from_numpy(tm.duel_inputs(seen))).numpy()
    ours = policy.scores(seen)
    assert ours.shape == (60, 40, 2, 1 + 2 * len(tm.DUEL_SIZES) + (1 + len(tm.DUEL_QUOTES)) ** 2)
    assert np.abs(ours - scores).max() < 1e-4
    # They add up in different orders, so where two choices are level to six digits they may pick different ones.
    best_two = np.sort(scores, -1)[..., -2:]
    clear = best_two[..., 1] - best_two[..., 0] > 1e-4
    assert clear.mean() > 0.99 and (policy.choices(seen) == scores.argmax(-1))[clear].all()
    assert len(np.unique(policy.choices(seen))) > 10, "a trader that always does the same would prove little"


def test_games_go_the_same_in_the_engine(trader):
    seeds = evaluate.TRAINING[-20:]
    engine = export.playing(tm.DuelPolicy(export.weights(trader)))
    assert (evaluate.play(engine, seeds) == evaluate.play(trader.play, seeds)).mean() > 0.9


def test_what_the_engine_refuses(trader):
    whole = export.weights(trader)
    assert len(whole) == tm.DUEL_WEIGHTS and whole.dtype == np.int16
    with pytest.raises(ValueError):
        tm.DuelPolicy(whole[:-1])
    large = ppo.Trader()
    with torch.no_grad():
        large.policy[0].weight[0, 0] = 8.5
    with pytest.raises(ValueError):
        export.weights(large)
