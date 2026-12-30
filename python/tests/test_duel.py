import subprocess
import sys

import numpy as np
import pytest

import tradematch as tm

PLAYER, AI = tm.Seat.PLAYER, tm.Seat.AI


def quote_the_best_prices(batch):
    seen, moves = batch.observations, batch.moves
    moves["kind"] = tm.MoveKind.QUOTE
    moves["bid_price"], moves["ask_price"] = seen["bid_prices"][..., 0], seen["ask_prices"][..., 0]
    moves["bid_quantity"] = moves["ask_quantity"] = 200


def play(batch, seeds, policy):
    batch.reset(seeds)
    while not batch.finished:
        policy(batch)
        batch.step()
    return batch.values.copy()


def test_a_batch_plays_duels_through_its_arrays():
    batch = tm.DuelBatch(5, seconds=20)
    assert batch.finished and batch.games == 5
    batch.reset(range(5))
    assert batch.moves.shape == batch.observations.shape == batch.values.shape == (5, 2)
    assert (batch.values == 10_000_000).all() and (batch.observations["seconds_left"] == 20).all()
    book = batch.observations[0, AI]
    assert (np.diff(book["bid_prices"][:5]) < 0).all() and (np.diff(book["ask_prices"][:5]) > 0).all()
    assert (batch.observations["mids"][..., :10] > 0).all() and (batch.observations["bought"][..., 0] > 0).all()

    # Each kind of move does what it says, for the seat that makes it.
    hold, quote, buy, sell = tm.MoveKind
    batch.moves["kind"][:, AI] = [hold, quote, buy, sell, hold]
    batch.moves["bid_price"], batch.moves["ask_price"] = 10_500, 9_500
    batch.moves["bid_quantity"] = batch.moves["ask_quantity"] = 300
    batch.moves[1, AI] = (tm.MoveKind.QUOTE, 9_900, 100, 10_100, 200)
    batch.step()
    account = batch.observations["account"]
    assert account["position"][:, AI].tolist() == [0, 0, 300, -300, 0]
    assert (account["bid_price"][1, AI], account["ask_quantity"][1, AI]) == (9_900, 200)
    assert (account["position"][:, PLAYER] == 0).all() and (account["cash"][:, PLAYER] == 10_000_000).all()
    assert (batch.observations["seconds_left"] == 19).all()


def test_results_depend_on_the_seeds_and_not_on_the_threads():
    alone, crowd = tm.DuelBatch(6, seconds=30, threads=1), tm.DuelBatch(6, seconds=30, threads=4)
    assert (alone.threads, crowd.threads) == (1, 4)
    result = play(alone, range(6), quote_the_best_prices)
    assert (play(crowd, range(6), quote_the_best_prices) == result).all()
    assert (play(alone, range(6), quote_the_best_prices) == result).all()
    assert (play(crowd, range(10, 16), quote_the_best_prices) != result).any()
    # The agents and the market's temper are arguments, as they are for the simulator.
    calm = tm.DuelBatch(6, seconds=30, volatility=0.0, news_probability=0.0)
    moved = np.abs(crowd.observations["mids"][:, AI, 0] - crowd.observations["mids"][:, AI, 29]).mean()
    play(calm, range(10, 16), quote_the_best_prices)
    assert np.abs(calm.observations["mids"][:, AI, 0] - calm.observations["mids"][:, AI, 29]).mean() < moved


def test_the_arrays_are_views_that_outlive_the_batch():
    batch = tm.DuelBatch(2, seconds=5)
    batch.reset([1, 2])
    seen, values = batch.observations, batch.values
    batch.step()
    assert (seen["seconds_left"] == 4).all(), "an array should show each step without being fetched again"
    for array in (seen, values):
        with pytest.raises(ValueError):
            array[0, 0] = array[1, 1]
    del batch
    assert (seen["seconds_left"] == 4).all() and values.shape == (2, 2)


def test_the_ai_reads_both_sides_and_its_choices_become_moves():
    batch = tm.DuelBatch(3, seconds=5)
    batch.reset([1, 2, 3])
    inputs = tm.duel_inputs(batch.observations)
    assert inputs.shape == (3, 2, 2, tm.DUEL_INPUTS) and inputs.dtype == np.float32 and (np.abs(inputs) <= 1).all()
    # An array with gaps, such as one seat's, reads the same.
    assert (tm.duel_inputs(batch.observations[:, AI]) == inputs[:, AI]).all()

    sizes = tm.DUEL_SIZES
    quotes, choices = 1 + 2 * len(sizes), 1 + 2 * len(sizes) + (1 + len(tm.DUEL_QUOTES)) ** 2
    batch.moves[:] = tm.duel_moves(np.array([[quotes, choices - 1], [0, 1], [0, quotes - 1]]), batch.observations)
    assert batch.moves["kind"][:, AI].tolist() == [tm.MoveKind.QUOTE, tm.MoveKind.BUY, tm.MoveKind.SELL]
    assert (batch.moves["bid_quantity"][1, AI], batch.moves["ask_quantity"][2, AI]) == (sizes[0], sizes[-1])
    best, behind = batch.observations["ask_prices"][0, AI, 0], tm.DUEL_QUOTES[-1]
    assert (batch.moves["ask_price"][0, AI], batch.moves["bid_quantity"][0].tolist()) == (best + behind, [0, 1_000])
    batch.step()
    position = batch.observations["account"]["position"]
    assert position[:, PLAYER].tolist() == [0, 0, 0] and position[1:, AI].tolist() == [sizes[0], -1_000]

    for wrong in (np.zeros(3), batch.moves):
        with pytest.raises(TypeError):
            tm.duel_inputs(wrong)
    with pytest.raises(ValueError):
        tm.duel_moves(np.zeros(3, int), batch.observations)
    for unknown in (-1, choices):
        with pytest.raises(IndexError):
            tm.duel_moves(np.full((3, 2), unknown), batch.observations)


def test_what_a_batch_refuses():
    batch = tm.DuelBatch(2, seconds=2)
    with pytest.raises(RuntimeError):
        batch.step()
    for seeds in ([1], [1, 2, 3]):
        with pytest.raises(ValueError):
            batch.reset(seeds)
    play(batch, [1, 2], quote_the_best_prices)
    with pytest.raises(RuntimeError):
        batch.step()
    for options in ({"seconds": 0}, {"warmup_seconds": 0}, {"position_limit": 0}):
        with pytest.raises(ValueError):
            tm.DuelBatch(1, **options).reset([1])
    with pytest.raises(ValueError):
        tm.DuelBatch(0)


def test_numpy_is_only_needed_for_duels():
    script = "import sys, tradematch as tm; tm.MarketSimulator().run(1.0); assert 'numpy' not in sys.modules"
    subprocess.run([sys.executable, "-c", script], check=True)
