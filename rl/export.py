"""Writes the AI's three levels into the engine, as src/duel_levels.cpp: one training run's network at three points.

    uv run export.py runs/full 48 64 92000        # the steps of learning that Easy, Medium, and Hard had taken
"""

import argparse
from pathlib import Path

import numpy as np
import torch
from torch import nn

import evaluate
import ppo
import tradematch as tm

STEP = 1 / 4_096  # the engine keeps weights as 16-bit integers, in steps of this


def weights(trader: ppo.Trader) -> np.ndarray:
    """The policy's weights as DuelPolicy reads them: by layer, each input's weight in every output, then the biases."""
    layers = [layer for layer in trader.policy if isinstance(layer, nn.Linear)]
    parts = [part for layer in layers for part in (layer.weight.detach().T.flatten(), layer.bias.detach())]
    steps = (torch.cat(parts) / STEP).round()
    if steps.abs().max() > np.iinfo(np.int16).max:
        raise ValueError("a weight is too large for 16 bits")
    return steps.numpy().astype(np.int16)


def playing(policy: tm.DuelPolicy) -> evaluate.Strategy:
    """A network as it plays in the game itself, run by the engine."""

    def play(seen: np.ndarray, moves: np.ndarray) -> None:
        moves[:] = tm.duel_moves(policy.choices(seen), seen)

    return play


def source(levels: dict[str, np.ndarray]) -> str:
    """The C++ that holds the levels' weights."""
    arrays = []
    for name, numbers in levels.items():
        lines, line = [], "   "
        for number in numbers:
            word = f" {number},"
            if len(line + word) > 120:
                lines.append(line)
                line = "   "
            line += word
        whole = "\n".join([*lines, line.rstrip(",")])
        arrays.append(f"constexpr std::array<std::int16_t, DuelPolicy::kWeights> k{name}{{\n{whole}}};\n")
    cases = "".join(
        f"""        case DuelLevel::{name}: {{
            static const DuelPolicy policy(k{name});
            return policy;
        }}
"""
        for name in levels
    )
    return f"""// The AI's weights at each level, written by rl/export.py.
#include "tradematch/duel_policy.hpp"

#include <array>
#include <cstdint>
#include <stdexcept>

namespace tradematch {{

namespace {{

// clang-format off
{"".join(arrays)}// clang-format on

}}  // namespace

const DuelPolicy& duel_ai(DuelLevel level) {{
    switch (level) {{
{cases}    }}
    throw std::invalid_argument("the AI has no such level");
}}

}}  // namespace tradematch
"""


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("folder", type=Path)
    parser.add_argument("steps", type=int, nargs=3, metavar=("EASY", "MEDIUM", "HARD"))
    options = parser.parse_args()
    networks = [weights(ppo.load(options.folder, number)) for number in options.steps]
    target = Path(__file__).parent.parent / "src" / "duel_levels.cpp"
    target.write_text(source(dict(zip(("Easy", "Medium", "Hard"), networks))))
    print(f"wrote {target.relative_to(target.parent.parent)}: uv sync builds it in")
