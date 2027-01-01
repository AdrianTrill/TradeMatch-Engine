import numpy as np
import pytest

import evaluate
import strategies
import tradematch as tm
import tune


@pytest.fixture
def market():
    """One game's observation, with a book around 10,000 that is even on both sides, and a move to fill in."""
    batch = tm.DuelBatch(1, seconds=5)
    batch.reset([1])
    seen, moves = batch.observations[:, tm.Seat.AI].copy(), batch.moves[:, tm.Seat.AI].copy()
    seen["bid_prices"], seen["ask_prices"] = 9_999 - np.arange(10), 10_001 + np.arange(10)
    seen["bid_quantities"] = seen["ask_quantities"] = 500
    seen["mids"], seen["seconds_left"] = 10_000, 100
    return seen, moves


def test_the_formula_matches_a_worked_example(market):
    # gamma 0.001 and 100 seconds left: a lot is worth 0.001 * 49 * 100 = 4.9 ticks. Long 200 shares, its middle is
    # 10,000 - 2 * 4.9 = 9,990.2. With kappa 0.5, half its spread is 4.9 / 2 + ln(1.002) / 0.001 = 4.448.
    seen, moves = market
    seen["account"]["position"] = 200
    strategies.AvellanedaStoikov(gamma=0.001, kappa=0.5, size=300)(seen, moves)
    assert (moves["bid_price"][0], moves["ask_price"][0]) == (9_985, 9_995)
    assert moves["kind"][0] == tm.MoveKind.QUOTE and moves["bid_quantity"][0] == 300
    seen["seconds_left"] = 0  # with no time left there is no risk to be paid for: 10,000 give or take 1.998
    strategies.AvellanedaStoikov(gamma=0.001, kappa=0.5, size=300)(seen, moves)
    assert (moves["bid_price"][0], moves["ask_price"][0]) == (9_998, 10_002)


def test_the_simple_maker_leans_against_what_it_holds(market):
    seen, moves = market
    seen["account"]["position"] = -500
    strategies.SimpleMaker(distance=3, shift=8, size=100)(seen, moves)
    assert (moves["bid_price"][0], moves["ask_price"][0]) == (10_001, 10_007)


def test_the_takers_follow_the_book_and_treat_both_sides_alike(market):
    seen, moves = market
    weights = strategies.LinearForecast.fit(evaluate.TRAINING[-200:], ahead=3)
    for taker in (
        strategies.OneLineRule(threshold=0.5, through=1, size=400),
        strategies.LinearForecast(threshold=1.0, through=1, size=400, weights=weights),
    ):
        taker(seen, moves)
        assert moves["kind"][0] == tm.MoveKind.HOLD, "an even book says nothing"
        for heavy, thin, kind, price in (
            ("bid", "ask", tm.MoveKind.BUY, ("bid_price", 10_002)),
            ("ask", "bid", tm.MoveKind.SELL, ("ask_price", 9_998)),
        ):
            leaning = seen.copy()
            leaning[f"{heavy}_quantities"][:, 0], leaning[f"{thin}_quantities"][:, 0] = 8_000, 100
            taker(leaning, moves)
            assert moves["kind"][0] == kind and moves[price[0]][0] == price[1]


def test_settings_may_differ_from_game_to_game():
    seeds = evaluate.TRAINING[-3:]
    sizes = np.array([0, 100, 1_000])
    together = evaluate.play(strategies.OneLineRule(0.3, 0, sizes), seeds, seconds=20)
    rules = [strategies.OneLineRule(0.3, 0, size) for size in sizes]
    alone = [evaluate.play(rule, [seed], seconds=20)[0] for rule, seed in zip(rules, seeds)]
    assert together[0] == 0 and together.tolist() == alone


def test_doing_nothing_makes_nothing_and_leaves_the_market_alone():
    seeds, rule = evaluate.TRAINING[-4:], strategies.OneLineRule(0.3, 0, 1_000)
    idle, busy = evaluate.play_both(evaluate.hold, rule, seeds, seconds=20)
    assert (idle == 0).all() and (evaluate.play(evaluate.hold, seeds) == idle).all()
    # So whoever plays against it makes what it would alone, from either seat.
    assert (busy == evaluate.play(rule, seeds, seconds=20)).all() and (busy != 0).any()


def test_no_market_has_two_uses():
    ranges = [evaluate.TRAINING, evaluate.TUNING, evaluate.PROGRESS, evaluate.SPENT, evaluate.FINAL_TEST]
    assert all(before.stop <= after.start for before, after in zip(ranges, ranges[1:]))


def test_comparing_in_pairs_cancels_what_a_market_does_to_both():
    luck = np.random.default_rng(1).normal(0, 1_000, 4_000)
    mean, margin = evaluate.mean_and_margin((luck + 50) - luck)
    assert mean == pytest.approx(50) and margin == pytest.approx(0, abs=1e-6)
    mean, margin = evaluate.mean_and_margin(luck)
    assert margin == pytest.approx(1.96 * 1_000 / 4_000**0.5, rel=0.05) and abs(mean) < 2 * margin


def test_tuning_finds_the_best_setting(monkeypatch):
    # Where a setting's profit is known, and noisy, the search should end near the best one.
    noise = np.random.default_rng(2)

    def scores(_, settings, seeds):
        return -((settings["size"] - 7) ** 2) + noise.normal(0, 1, len(settings["size"]))

    monkeypatch.setattr(tune, "scores", scores)
    settings, _ = tune.tune(strategies.OneLineRule, lambda count: {"size": np.linspace(0, 20, count)})
    assert settings["size"] == pytest.approx(7, abs=1.5)


@pytest.mark.parametrize("at_once", [6, 2])  # games: two settings together, or one in parts
def test_scores_keep_each_settings_games_apart(monkeypatch, at_once):
    monkeypatch.setattr(evaluate, "AT_ONCE", at_once)
    seeds, sizes = evaluate.TRAINING[-3:], np.array([0, 300, 1_000, 2_000])
    settings = {"threshold": np.full(4, 0.3), "through": np.zeros(4, int), "size": sizes}
    alone = [evaluate.play(strategies.OneLineRule(0.3, 0, size), seeds).mean() for size in sizes]
    assert tune.scores(strategies.OneLineRule, settings, seeds).tolist() == pytest.approx(alone)
