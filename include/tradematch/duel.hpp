#ifndef TRADEMATCH_DUEL_HPP
#define TRADEMATCH_DUEL_HPP

#include "tradematch/journal.hpp"
#include "tradematch/market_data.hpp"
#include "tradematch/matching_engine.hpp"
#include "tradematch/simulator.hpp"
#include "tradematch/types.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <span>
#include <vector>

namespace tradematch {

// The two sides of a duel, who trade one market under the same rules.
enum class Seat : std::uint8_t {
    Player,
    Ai
};

inline constexpr std::size_t kSeatCount = 2;

// One decision, of which a seat makes at most one a second. Its prices and quantities, like an observation's, are
// 64-bit integers, as NumPy's are.
struct DuelMove {
    enum class Kind : std::uint8_t {
        Hold,   // leave the quotes as they are
        Quote,  // make these the seat's resting bid and ask, where a quantity of 0 wants none
        Buy,    // take up to bid_quantity shares now, at bid_price or better
        Sell    // take up to ask_quantity shares now, at ask_price or better
    };

    Kind kind{Kind::Hold};
    std::int64_t bid_price{};
    std::int64_t bid_quantity{};
    std::int64_t ask_price{};
    std::int64_t ask_quantity{};
};

// What a seat holds: its money, its shares, and the quotes of its last Quote that still rest.
struct DuelAccount {
    std::int64_t cash{};      // cents
    std::int64_t position{};  // shares, negative when short
    std::int64_t bid_price{};
    std::int64_t bid_quantity{};
    std::int64_t ask_price{};
    std::int64_t ask_quantity{};

    bool operator==(const DuelAccount&) const = default;
};

// Everything a seat may base a move on: the market as its public feed shows it, and the seat's own account. A visitor
// sees all of it on the page. The simulator's fair value isn't here, and nothing that fills this in can reach it.
struct DuelObservation {
    static constexpr std::size_t kLevels = 10;   // price levels a side
    static constexpr std::size_t kSeconds = 30;  // seconds of history

    std::int64_t seconds_left{};

    // The order book's levels, best first. A quantity of 0 means there is no such level.
    std::array<std::int64_t, kLevels> bid_prices{};
    std::array<std::int64_t, kLevels> bid_quantities{};
    std::array<std::int64_t, kLevels> ask_prices{};
    std::array<std::int64_t, kLevels> ask_quantities{};

    // The last seconds, newest first: the middle of the best bid and ask each ended on, and the shares that aggressive
    // buyers and sellers took during it. Seconds from before the market opened repeat the first middle price.
    std::array<double, kSeconds> mids{};
    std::array<std::int64_t, kSeconds> bought{};
    std::array<std::int64_t, kSeconds> sold{};

    DuelAccount account;

    bool operator==(const DuelObservation&) const = default;
};

// The last seconds of a market, kept from what its feed publishes: every trade, and the best prices as each second
// ends.
class MarketHistory {
public:
    void add_trades(std::span<const Trade> trades);
    void end_second(const TopOfBook& top);

    void write_to(DuelObservation& observation) const;

private:
    struct Second {
        double mid{};
        std::int64_t bought{};
        std::int64_t sold{};
    };

    std::array<Second, DuelObservation::kSeconds> seconds_{};  // newest first
    std::size_t known_{0};
    Second current_;
};

// Puts an observation together from public market data and the seat's own account. This is the only place one is made,
// and it takes no simulator.
DuelObservation make_observation(const DepthBook& depth,
                                 const MarketHistory& history,
                                 const DuelAccount& account,
                                 std::int64_t seconds_left);

// Hears of every trade in a duel's market as it happens, the warm-up's included, and which of the two sides, if either,
// bought or sold in it.
class DuelListener {
public:
    DuelListener() = default;
    DuelListener(const DuelListener&) = default;
    DuelListener& operator=(const DuelListener&) = default;
    DuelListener(DuelListener&&) = default;
    DuelListener& operator=(DuelListener&&) = default;
    virtual ~DuelListener() = default;

    virtual void on_trade(Timestamp time,
                          const Trade& trade,
                          std::optional<Seat> buyer,
                          std::optional<Seat> seller) = 0;
};

struct DuelConfig {
    // The seed, the agents, and the volatility. The duel sets the symbol, the random streams, and the length of
    // continuous trading itself.
    SimulationConfig market;
    Timestamp warmup{10'000'000'000};     // continuous trading before the start, so that both sides have a past to read
    Timestamp duration{180'000'000'000};  // from the start to the bell
    std::int64_t cash{10'000'000};        // cents each side starts with
    std::int64_t position_limit{1'000};   // shares either side may be long or short
    // How long a program's move takes to reach the market, a second at most: about what a person needs to see something
    // and press a key. Without it a program would win by being first, whatever it decided.
    Timestamp reaction{500'000'000};
};

// A game between two sides who trade one simulated market, starting with the same cash and position limit. When the
// bell rings, whatever orders they have left are cancelled, and the closing auction, which neither can join, sets the
// price that values both positions, so neither can push it.
//
// Orders reach the market in two ways. A person sends them by hand, with submit(), cancel(), and replace(). A program
// makes moves, at most one a second, and each arrives half a second after it was made, for a person's hand takes time
// too. An order that could take a seat past its limit, if it and all of the seat's open orders filled, is refused, and
// so is one priced more than 5% away from the last trade. A move's orders are cut to fit both.
//
// A game depends only on its configuration and on what the seats send and when, so replaying their orders replays it
// exactly, on every platform. Everyone who plays a seed meets the same market (RandomStreams::Separate).
class Duel final : private OrderFeedListener {
public:
    // Runs the market up to the start of the game. With a journal, every command either side or the agents send is
    // recorded.
    explicit Duel(const DuelConfig& config = {}, JournalWriter* journal = nullptr, DuelListener* listener = nullptr);
    Duel(const Duel&) = delete;
    Duel& operator=(const Duel&) = delete;
    Duel(Duel&&) = delete;
    Duel& operator=(Duel&&) = delete;
    ~Duel() override;

    // Runs the market for one of its steps, 10 ms by default. Does nothing once the game is finished.
    void step();

    // Runs the market for a second. When that brings the bell, the closing auction follows, and the game is finished.
    void run_second();

    // Whether the seats can still trade.
    bool open() const noexcept {
        return market_.session() == SessionPhase::Continuous;
    }

    // Whether the closing price is known.
    bool finished() const noexcept {
        return market_.session() == SessionPhase::Closed;
    }

    Timestamp time_left() const noexcept;

    SubmitResult submit(Seat seat, OrderRequest order);
    CancelResult cancel(Seat seat, OrderId order_id);
    ReplaceResult replace(Seat seat, OrderRequest replacement);

    // Sends a seat's move for this second, which the market gets after the reaction time, or never if the bell rings
    // first. Returns false, and does nothing, after the bell or within a second of the seat's last move.
    bool move(Seat seat, const DuelMove& move);

    DuelObservation observe(Seat seat) const;
    DuelAccount account(Seat seat) const;

    // What a share is worth, in cents: the closing price once it is known, and until then the middle of the best bid
    // and ask.
    double mark() const;

    // A seat's cash and shares together, in cents.
    double value(Seat seat) const;

    // The most shares a seat could still order on one side and stay within its limit, even if all it ordered filled.
    std::int64_t room(Seat seat, Side side) const {
        return room(seat, side, 0);
    }

    std::int64_t position_limit() const noexcept {
        return position_limit_;
    }

    const MarketSimulator& market() const noexcept {
        return market_;
    }

private:
    struct Order {
        OrderId id{};
        Seat seat{Seat::Player};
        Side side{Side::Buy};
        std::int64_t quantity{};
        std::int64_t filled{};
    };

    struct Holdings {
        std::int64_t cash{};
        std::int64_t position{};
        std::array<OrderId, 2> quotes{};  // the bid and the ask of the last Quote, or 0
        Timestamp next_move{};
        std::optional<DuelMove> sent;  // the last move, while it is on its way
        Timestamp arrival{};
    };

    void on_order_events(SymbolId symbol, std::span<const OrderEvent> events, std::span<const Trade> trades) override;
    std::optional<Seat> fill(OrderId order_id, Side side, const Trade& trade);

    void receive_moves();
    void quote(Seat seat, const DuelMove& move);
    void take(Seat seat, Side side, std::int64_t price, std::int64_t quantity);
    SubmitResult send(Seat seat, OrderRequest order);
    void ring_the_bell();

    const OrderBook& book() const;
    Order* find(Seat seat, OrderId order_id);
    std::optional<RestingOrderView> resting_quote(Seat seat, Side side) const;
    std::optional<Price> best_of_the_others(Seat seat, Side side) const;
    std::int64_t open_quantity(Seat seat, Side side, OrderId except) const;
    std::int64_t room(Seat seat, Side side, OrderId except) const;
    Price within_reach(std::int64_t price) const;

    std::int64_t position_limit_;
    Timestamp reaction_;
    DuelListener* listener_;
    MarketSimulator market_;
    Timestamp bell_;
    MarketHistory history_;
    std::array<Holdings, kSeatCount> holdings_{};
    std::vector<Order> orders_;  // both seats' orders that may still be open, oldest first
};

}  // namespace tradematch

#endif
