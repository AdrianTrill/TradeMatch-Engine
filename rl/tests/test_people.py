import numpy as np
import pytest

import evaluate
import people
import tradematch as tm


def test_a_person_acts_a_second_after_looking_and_starts_every_game_afresh():
    looks = []

    def wants_more_each_time(seen, _):
        looks.append(int(seen["seconds_left"][0]))
        return np.full(len(seen), len(looks) / 4)

    person, batch = people.Person(wants_more_each_time, every=3, shares=400), tm.DuelBatch(2, seconds=7)
    for _ in range(2):
        looks.clear()
        batch.reset([1, 2])
        held = []
        while not batch.finished:
            person(batch.observations[:, tm.Seat.AI], batch.moves[:, tm.Seat.AI])
            batch.step()
            held.append(batch.observations["account"]["position"][0, tm.Seat.AI])
        assert looks == [7, 4, 1]
        assert held == [0, 100, 100, 100, 200, 200, 200]  # the last look comes too late to act on


@pytest.mark.parametrize(
    ("habit", "rising"),
    [
        (people.trend, {"mids": (5, 9_997.0)}),
        (people.best_prices, {"bid_quantities": (0, 1_100)}),
        (people.whole_book, {"bid_quantities": (6, 9_000)}),
    ],
)
def test_habits_go_by_what_they_say(habit, rising):
    batch = tm.DuelBatch(3, seconds=5)
    batch.reset([1, 2, 3])
    seen = batch.observations[:, tm.Seat.AI].copy()
    seen["mids"], seen["bid_quantities"], seen["ask_quantities"] = 10_000, 500, 500
    for name, (place, value) in rising.items():  # the first market rises, and the second is its mirror image
        seen[name][0, place] = value
        if name == "mids":
            seen[name][1, place] = 20_000 - value
        else:
            seen["ask_quantities"][1, place] = value
    wanted = habit(seen, np.random.default_rng(1))
    assert wanted[:2].tolist() == [1, -1] and np.isnan(wanted[2]), "and nothing is to be done about the third"


def test_guessing_gains_nothing_and_the_trend_pays():
    seeds = evaluate.TRAINING[-400:]
    guessing, following = (evaluate.play(people.Person(habit), seeds) for habit in (people.guess, people.trend))
    assert guessing.mean() < 100 < following.mean()
