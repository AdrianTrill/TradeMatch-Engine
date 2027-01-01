#ifndef TRADEMATCH_DUEL_GAME_HPP
#define TRADEMATCH_DUEL_GAME_HPP

#include "tradematch/duel.hpp"
#include "tradematch/duel_policy.hpp"
#include "tradematch/types.hpp"

#include <cstddef>
#include <cstdint>
#include <optional>
#include <span>
#include <vector>

namespace tradematch {

// A duel between a person and the AI. The AI looks at the market as each second begins, and its move arrives half a
// second later; the person orders whenever they like, at once or to rest at a price.
//
// Everything the person does is written down. Doing the same again, on the same market and against the same level,
// gives the same game to the cent on every platform, so nobody needs to be believed about their score: it can be worked
// out again from the seed, the level, and the actions.
class DuelGame final : private DuelListener {
public:
    static constexpr std::int64_t kStepsPerSecond = 100;
    static constexpr std::size_t kMaxActions = 1'000;  // more than anyone could need by hand, and a bound for a replay

    // Something the person did. Only what was accepted is written down, since nothing else changes the game.
    struct Action {
        enum class Kind : std::uint8_t {
            Buy,
            Sell,
            Cancel,
            Move
        };

        std::int64_t step{};  // how many of the game's steps had been taken by then
        Kind kind{Kind::Buy};
        std::int64_t quantity{};  // shares to buy or sell
        Price price{};            // to buy or sell at, or to move an order to; 0 buys or sells at once, at any price
        std::size_t order{};      // the order to cancel or move, counting the person's own from 0

        bool operator==(const Action&) const = default;
    };

    struct Fill {
        Timestamp time{};
        Seat seat{Seat::Player};
        Side side{Side::Buy};
        Price price{};
        Quantity quantity{};
        OrderId order_id{};
        bool made{};  // the order was resting, and the other side came to it

        bool operator==(const Fill&) const = default;
    };

    struct OpenOrder {
        OrderId id{};
        Side side{Side::Buy};
        Price price{};
        std::int64_t quantity{};  // what was asked for, of which `remaining` is still open
        std::int64_t remaining{};
        Timestamp time{};
    };

    // Runs the market up to the start, where the AI makes its first move. The listener hears of every trade, from the
    // opening auction on.
    DuelGame(std::uint64_t seed, DuelLevel level, DuelListener* listener = nullptr);

    // Runs the game for 10 ms. Does nothing once it is finished.
    void step();

    // Orders shares for the person: at once, at whatever price, if the price is 0, and otherwise at that price or
    // better, resting there until they trade.
    SubmitResult send(Side side, std::int64_t quantity, Price price = 0);
    CancelResult cancel(OrderId order_id);

    // Moves what is left of an order to another price.
    ReplaceResult move(OrderId order_id, Price price);

    // Does what was done in another game, each thing at its step, and plays on to the end. Throws std::invalid_argument
    // if that can't have been a game: actions out of order, after the bell, or that aren't possible.
    void replay(std::span<const Action> actions);

    const Duel& duel() const noexcept {
        return duel_;
    }

    const std::vector<Action>& actions() const noexcept {
        return actions_;
    }

    // Every fill of either side, oldest first. The AI's are for after the game: until then they would give away what it
    // holds.
    const std::vector<Fill>& fills() const noexcept {
        return fills_;
    }

    std::vector<OpenOrder> open_orders() const;

private:
    void on_trade(Timestamp time, const Trade& trade, std::optional<Seat> buyer, std::optional<Seat> seller) override;
    void let_the_ai_move();
    bool perform(const Action& action);
    bool full() const noexcept {
        return actions_.size() >= kMaxActions;
    }

    const DuelPolicy* ai_;
    DuelListener* listener_;
    std::int64_t steps_{0};
    std::vector<Action> actions_;
    std::vector<OpenOrder> orders_;  // every order the person sent, oldest first
    std::vector<Fill> fills_;
    Duel duel_;  // last, since it trades, and tells of it, while it is made
};

}  // namespace tradematch

#endif
