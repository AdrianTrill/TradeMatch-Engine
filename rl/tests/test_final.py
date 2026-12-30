import json

import evaluate
import final


def test_the_final_test_runs_only_once(tmp_path, monkeypatch, capsys):
    runs = []

    def run(seeds):
        runs.append(seeds)
        five, none = {"mean": 5, "margin": 1}, {"mean": 0, "margin": 0}
        market = {"made": {"Hard": five, "Nothing": none}, "ahead": {"Hard": {"Nothing": five}}}
        wins = {"Hard": {"Nothing": 0.75}}
        return {"games": len(seeds), "markets": {"the market it trained in": market}, "wins": wins}, {}

    monkeypatch.setattr(final, "RESULT", tmp_path / "final.json")
    monkeypatch.setattr(final, "GAMES", tmp_path / "final.npz")
    monkeypatch.setattr(final, "run", run)
    final.main()
    once = json.loads(final.RESULT.read_text())
    final.main()
    assert runs == [evaluate.FINAL_TEST] and json.loads(final.RESULT.read_text()) == once
    shown = capsys.readouterr().out
    assert shown.count("| Nothing | 0 ± 0 | 5 ± 1 | 75% |") == 2 and "runs only once" in shown

