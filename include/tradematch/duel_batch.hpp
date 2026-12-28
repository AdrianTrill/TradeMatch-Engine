#ifndef TRADEMATCH_DUEL_BATCH_HPP
#define TRADEMATCH_DUEL_BATCH_HPP

#include "tradematch/duel.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <span>
#include <vector>

namespace tradematch {

// Many duels played side by side, a second at a time, on a pool of threads: how a program learns to play, and how it is
// scored. Both seats of every game make moves. A game depends only on its seed and its moves, so its result is the
// same alone, in a batch, and on any number of threads.
//
// The moves, observations, and values live in arrays indexed by game, then by seat, that stay where they are for the
// batch's lifetime, so that a caller in another language can work on them in place.
class DuelBatch {
public:
    using Moves = std::array<DuelMove, kSeatCount>;
    using Observations = std::array<DuelObservation, kSeatCount>;
    using Values = std::array<double, kSeatCount>;

    // `threads` counts the calling thread; 0 uses every core.
    DuelBatch(std::size_t games, DuelConfig config, std::size_t threads = 0);
    DuelBatch(const DuelBatch&) = delete;
    DuelBatch& operator=(const DuelBatch&) = delete;
    DuelBatch(DuelBatch&&) = delete;
    DuelBatch& operator=(DuelBatch&&) = delete;
    ~DuelBatch();

    // Starts every game anew, each on the market of its seed, and clears the moves.
    void reset(std::span<const std::uint64_t> seeds);

    // Makes every seat's move, then runs every market for a second. After the last second the games are finished, and
    // the values are at the closing price.
    void step();

    // The moves of the next step. They stay as they are until they are changed.
    std::span<Moves> moves() noexcept {
        return moves_;
    }

    std::span<const Observations> observations() const noexcept {
        return observations_;
    }

    // What each seat's cash and shares are worth, in cents.
    std::span<const Values> values() const noexcept {
        return values_;
    }

    // Games all last the same time, so they finish together. True before the first reset too.
    bool finished() const noexcept;

    std::size_t games() const noexcept {
        return games_.size();
    }

    std::size_t threads() const noexcept;

    const Duel& game(std::size_t index) const {
        return *games_.at(index);
    }

private:
    class Pool;

    void look(std::size_t index);

    DuelConfig config_;
    std::vector<std::unique_ptr<Duel>> games_;
    std::vector<Moves> moves_;
    std::vector<Observations> observations_;
    std::vector<Values> values_;
    std::unique_ptr<Pool> pool_;
};

}  // namespace tradematch

#endif
