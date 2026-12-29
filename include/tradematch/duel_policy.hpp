#ifndef TRADEMATCH_DUEL_POLICY_HPP
#define TRADEMATCH_DUEL_POLICY_HPP

#include "tradematch/duel.hpp"
#include "tradematch/types.hpp"

#include <array>
#include <cstddef>
#include <cstdint>

namespace tradematch {

// What the AI reads in a duel and what it can do there, defined once, so that its training, the browser, and the score
// check can't disagree about either. Both use only arithmetic that every platform rounds the same way.

// An observation as 59 numbers of about 1 or less, seen from one side of the market: its own side's levels, then the
// other side's, how the book leans, how the price has moved, the seat's quotes and position, and the time left. A
// seller's view of a market is a buyer's view of its mirror image, so a network that reads both can judge them with the
// same weights, and can't come to favor either.
inline constexpr std::size_t kDuelInputs = 59;
using DuelInputs = std::array<float, kDuelInputs>;

DuelInputs duel_inputs(const DuelObservation& seen, Side side);

// The choices it has each second, in order:
//   - wait, and leave its quotes as they are;
//   - buy one of these numbers of shares at once, or sell one of them, where the largest turns a full position around;
//   - quote 300 shares: no bid, or one this many ticks behind the best, and with each of those, no ask or one of them.
inline constexpr std::array<std::int64_t, 4> kDuelSizes{200, 500, 1'000, 2'000};
inline constexpr std::array<std::int64_t, 4> kDuelQuotes{-1, 0, 2, 5};
inline constexpr std::size_t kDuelChoices =
    1 + (2 * kDuelSizes.size()) + ((1 + kDuelQuotes.size()) * (1 + kDuelQuotes.size()));

// The move a choice stands for. Buying or selling at once may go up to five ticks past the best price. Throws
// std::out_of_range if there is no such choice.
DuelMove duel_move(std::size_t choice, const DuelObservation& seen);

}  // namespace tradematch

#endif
