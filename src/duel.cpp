#include "tradematch/duel.hpp"

#include <algorithm>
#include <limits>
#include <stdexcept>
#include <string_view>
#include <utility>

namespace tradematch {

namespace {

constexpr Timestamp kSecond = 1'000'000'000;
constexpr std::size_t kSymbol = 0;  // the duel's market has one
constexpr std::array kSides = {Side::Buy, Side::Sell};
constexpr std::array kSeats = {Seat::Player, Seat::Ai};

constexpr std::size_t index_of(Seat seat) noexcept {
    return static_cast<std::size_t>(seat);
}

constexpr std::size_t index_of(Side side) noexcept {
    return static_cast<std::size_t>(side);
}

SimulationConfig market_of(const DuelConfig& config) {
    const auto whole_seconds = [](Timestamp span) {
        return span >= kSecond && span % kSecond == 0;
    };
    SimulationConfig market = config.market;
    if (market.step <= 0 || kSecond % market.step != 0 || !whole_seconds(market.opening_auction) ||
        !whole_seconds(config.warmup) || !whole_seconds(config.duration)) {
        throw std::invalid_argument("a duel runs in whole seconds, each a whole number of steps");
    }
    if (config.reaction < 0 || config.reaction > kSecond || config.reaction % market.step != 0) {
        throw std::invalid_argument("a move reaches a duel's market within a second, after a whole number of steps");
    }
    if (config.position_limit <= 0 || std::cmp_greater(config.position_limit, std::numeric_limits<Quantity>::max())) {
        throw std::invalid_argument("a duel's position limit must be at least one share, and fit an order");
    }
    market.symbols = {"ACME"};
    market.random_streams = RandomStreams::Separate;
    market.continuous = config.warmup + config.duration;
    market.measure_latency = false;
    return market;
}

SubmitResult refused(RejectReason reason, Quantity quantity, std::string_view message) {
    SubmitResult result;
    result.reject_reason = reason;
    result.remaining_quantity = quantity;
    result.message = message;
    return result;
}

constexpr std::string_view kAfterTheBell = "The duel is over: no more orders.";
constexpr std::string_view kPastTheLimit = "With your open orders, this could take you past the position limit.";
constexpr std::string_view kOutOfReach = "This price is more than 5% away from the last trade.";
constexpr Price kReach = 20;  // a price may be a twentieth of the last trade's away from it

}  // namespace

void MarketHistory::add_trades(std::span<const Trade> trades) {
    for (const Trade& trade : trades) {
        if (!trade.auction) {
            (trade.aggressor_side == Side::Buy ? current_.bought : current_.sold) += trade.quantity;
        }
    }
}

void MarketHistory::end_second(const TopOfBook& top) {
    // With a side of the book empty, the middle price stays where it was.
    current_.mid = top.bid_price && top.ask_price ? static_cast<double>(*top.bid_price + *top.ask_price) / 2.0
                                                  : seconds_.front().mid;
    std::move_backward(seconds_.begin(), seconds_.end() - 1, seconds_.end());
    seconds_.front() = std::exchange(current_, Second{});
    known_ = std::min(known_ + 1, seconds_.size());
}

void MarketHistory::write_to(DuelObservation& observation) const {
    for (std::size_t age = 0; age < seconds_.size(); ++age) {
        const Second& second = seconds_[known_ == 0 ? 0 : std::min(age, known_ - 1)];
        observation.mids[age] = second.mid;
        observation.bought[age] = age < known_ ? second.bought : 0;
        observation.sold[age] = age < known_ ? second.sold : 0;
    }
}

DuelObservation make_observation(const DepthBook& depth,
                                 const MarketHistory& history,
                                 const DuelAccount& account,
                                 std::int64_t seconds_left) {
    DuelObservation observation;
    observation.seconds_left = seconds_left;
    const auto copy = [&depth](Side side, auto& prices, auto& quantities) {
        const std::vector<DepthLevel> levels = depth.levels(side, DuelObservation::kLevels);
        for (std::size_t index = 0; index < levels.size(); ++index) {
            prices[index] = levels[index].price;
            quantities[index] = static_cast<std::int64_t>(levels[index].quantity);
        }
    };
    copy(Side::Buy, observation.bid_prices, observation.bid_quantities);
    copy(Side::Sell, observation.ask_prices, observation.ask_quantities);
    history.write_to(observation);
    observation.account = account;
    return observation;
}

Duel::Duel(const DuelConfig& config, JournalWriter* journal, DuelListener* listener)
    : position_limit_(config.position_limit),
      reaction_(config.reaction),
      listener_(listener),
      market_(market_of(config), journal),
      bell_(config.market.opening_auction + config.warmup + config.duration) {
    for (Holdings& holdings : holdings_) {
        holdings.cash = config.cash;
    }
    market_.set_order_listener(this);
    while (market_.now() < config.market.opening_auction + config.warmup) {
        step();
    }
}

Duel::~Duel() {
    market_.set_order_listener(nullptr);
}

void Duel::step() {
    if (finished()) {
        return;
    }
    const bool was_open = open();
    market_.step();
    if (was_open && !open()) {
        ring_the_bell();
    }
    receive_moves();
    if (open() && market_.now() % kSecond == 0) {
        history_.end_second(market_.feed().top_of_book(market_.symbol(kSymbol)));
    }
}

void Duel::run_second() {
    const Timestamp until = market_.now() + kSecond;
    while (!finished() && (market_.now() < until || !open())) {
        step();
    }
}

Timestamp Duel::time_left() const noexcept {
    return std::max<Timestamp>(0, bell_ - market_.now());
}

// Takes both seats' orders out of the market, and forgets moves that haven't reached it. The closing auction has begun,
// but nobody has traded in it yet.
void Duel::ring_the_bell() {
    for (const Order& order : std::exchange(orders_, {})) {
        market_.cancel(kSymbol, order.id);  // some have filled already, which this leaves alone
    }
    for (Holdings& holdings : holdings_) {
        holdings.quotes = {};
        holdings.sent.reset();
    }
}

void Duel::on_order_events(SymbolId /*symbol*/, std::span<const OrderEvent> /*events*/, std::span<const Trade> trades) {
    history_.add_trades(trades);
    for (const Trade& trade : trades) {
        const auto buyer = fill(trade.buy_order_id, Side::Buy, trade);
        const auto seller = fill(trade.sell_order_id, Side::Sell, trade);
        if (listener_ != nullptr) {
            listener_->on_trade(market_.now(), trade, buyer, seller);
        }
    }
}

// Counts a trade toward the seat whose order it filled, and says which that was, if either.
std::optional<Seat> Duel::fill(OrderId order_id, Side side, const Trade& trade) {
    const auto order = std::ranges::find(orders_, order_id, &Order::id);
    if (order == orders_.end()) {
        return std::nullopt;
    }
    const std::int64_t shares = side == Side::Buy ? trade.quantity : -std::int64_t{trade.quantity};
    Holdings& holdings = holdings_[index_of(order->seat)];
    holdings.position += shares;
    holdings.cash -= shares * trade.price;
    order->filled += trade.quantity;
    return order->seat;
}

const OrderBook& Duel::book() const {
    return market_.engine().book(market_.symbol(kSymbol));
}

Duel::Order* Duel::find(Seat seat, OrderId order_id) {
    const auto order = std::ranges::find(orders_, order_id, &Order::id);
    return order != orders_.end() && order->seat == seat ? &*order : nullptr;
}

// The shares a seat's open orders on one side could still trade, leaving out one of them.
std::int64_t Duel::open_quantity(Seat seat, Side side, OrderId except) const {
    std::int64_t open = 0;
    for (const Order& order : orders_) {
        if (order.seat != seat || order.side != side || order.id == except) {
            continue;
        }
        if (const auto resting = book().get_order(order.id)) {
            open += resting->remaining_quantity;
        } else if (book().has_stop_order(order.id)) {
            open += order.quantity;
        }
    }
    return open;
}

// The most a seat could still ask for on one side and stay within its limit, even if everything it asked for filled.
std::int64_t Duel::room(Seat seat, Side side, OrderId except) const {
    const std::int64_t position = holdings_[index_of(seat)].position;
    return position_limit_ - (side == Side::Buy ? position : -position) - open_quantity(seat, side, except);
}

// The nearest price to this one that an order may have. Exchanges have such limits too: when a book runs out of bids,
// someone selling at any price would otherwise sell for a cent to whoever thought to bid one.
Price Duel::within_reach(std::int64_t price) const {
    const Price last = market_.feed().last_price(market_.symbol(kSymbol)).value_or(0);
    return std::clamp<std::int64_t>(price, std::max<Price>(last - (last / kReach), 1), last + (last / kReach));
}

SubmitResult Duel::submit(Seat seat, OrderRequest order) {
    if (!open()) {
        return refused(RejectReason::NotAllowedInAuction, order.quantity, kAfterTheBell);
    }
    if (order.quantity > room(seat, order.side)) {
        return refused(RejectReason::InvalidQuantity, order.quantity, kPastTheLimit);
    }
    if (order.price > 0 && order.price != within_reach(order.price)) {
        return refused(RejectReason::InvalidPrice, order.quantity, kOutOfReach);
    }
    return send(seat, order);
}

SubmitResult Duel::send(Seat seat, OrderRequest order) {
    std::erase_if(orders_,
                  [this](const Order& old) { return !book().has_order(old.id) && !book().has_stop_order(old.id); });
    order.owner = market_.participant_owner() + static_cast<OwnerId>(seat);
    order.self_trade_prevention = SelfTradePrevention::CancelOldest;
    // Known before it is sent, so that the trades of its own request already count.
    orders_.push_back(Order{market_.next_order_id(), seat, order.side, order.quantity, 0});
    return market_.submit(kSymbol, order);
}

CancelResult Duel::cancel(Seat seat, OrderId order_id) {
    if (find(seat, order_id) == nullptr) {
        return CancelResult{order_id, false, RejectReason::UnknownOrder, 0, "You have no open order with this ID."};
    }
    return market_.cancel(kSymbol, order_id);
}

ReplaceResult Duel::replace(Seat seat, OrderRequest replacement) {
    const auto refuse = [&replacement](RejectReason reason, std::string_view message) {
        ReplaceResult result;
        result.order_id = replacement.order_id;
        result.reject_reason = reason;
        result.message = message;
        return result;
    };
    const Order* order = find(seat, replacement.order_id);
    if (order == nullptr) {
        return refuse(RejectReason::UnknownOrder, "You have no open order with this ID.");
    }
    if (replacement.quantity > room(seat, order->side, order->id)) {
        return refuse(RejectReason::InvalidQuantity, kPastTheLimit);
    }
    if (replacement.price != within_reach(replacement.price)) {
        return refuse(RejectReason::InvalidPrice, kOutOfReach);
    }
    replacement.owner = market_.participant_owner() + static_cast<OwnerId>(seat);
    replacement.self_trade_prevention = SelfTradePrevention::CancelOldest;
    return market_.replace(kSymbol, replacement);
}

bool Duel::move(Seat seat, const DuelMove& move) {
    Holdings& holdings = holdings_[index_of(seat)];
    if (!open() || market_.now() < holdings.next_move) {
        return false;
    }
    holdings.next_move = market_.now() + kSecond;
    holdings.sent = move;
    holdings.arrival = market_.now() + reaction_;
    receive_moves();  // this one, if it takes no time
    return true;
}

// Makes the moves that reach the market now, the player's first.
void Duel::receive_moves() {
    for (const Seat seat : kSeats) {
        Holdings& holdings = holdings_[index_of(seat)];
        if (!holdings.sent || market_.now() < holdings.arrival) {
            continue;
        }
        const DuelMove move = *holdings.sent;
        holdings.sent.reset();
        switch (move.kind) {
            case DuelMove::Kind::Hold:
                break;
            case DuelMove::Kind::Quote:
                quote(seat, move);
                break;
            case DuelMove::Kind::Buy:
                take(seat, Side::Buy, move.bid_price, move.bid_quantity);
                break;
            case DuelMove::Kind::Sell:
                take(seat, Side::Sell, move.ask_price, move.ask_quantity);
                break;
        }
    }
}

std::optional<RestingOrderView> Duel::resting_quote(Seat seat, Side side) const {
    const OrderId order_id = holdings_[index_of(seat)].quotes[index_of(side)];
    return order_id == 0 ? std::nullopt : book().get_order(order_id);
}

// The best price on a side without the seat's own quote, if that is all there is at its price.
std::optional<Price> Duel::best_of_the_others(Seat seat, Side side) const {
    const auto own = resting_quote(seat, side);
    for (const DepthLevel& level : market_.feed().depth(market_.symbol(kSymbol)).levels(side, 2)) {
        if (!own || own->price != level.price || own->visible_quantity != level.quantity) {
            return level.price;
        }
    }
    return std::nullopt;
}

// Makes the seat's resting quotes the ones it asks for, as far as its limits allow. Quotes never take: one priced at or
// through the other side's best rests a tick short of it, as the market makers' do. A quote that stays at its price
// keeps its place in the queue, where it can shrink but not grow; any other is sent anew.
void Duel::quote(Seat seat, const DuelMove& move) {
    std::array<std::int64_t, 2> prices{move.bid_price, move.ask_price};
    const std::array<std::int64_t, 2> quantities{move.bid_quantity, move.ask_quantity};
    auto& [bid_price, ask_price] = prices;
    if (const auto best_bid = best_of_the_others(seat, Side::Buy)) {
        ask_price = std::max(ask_price, *best_bid + 1);
    }
    if (const auto best_ask = best_of_the_others(seat, Side::Sell)) {
        bid_price = std::min(bid_price, *best_ask - 1);
    }
    if (quantities[0] > 0 && quantities[1] > 0) {
        bid_price = std::min(bid_price, ask_price - 1);
    }
    for (std::int64_t& price : prices) {
        price = within_reach(price);
    }

    // The quotes that move or go are taken away first, so that an old one never stands in a new one's way.
    std::array<OrderId, 2>& quotes = holdings_[index_of(seat)].quotes;
    for (const Side side : kSides) {
        const std::size_t index = index_of(side);
        const auto resting = resting_quote(seat, side);
        if (resting && resting->price == prices[index] && quantities[index] > 0) {
            if (std::cmp_less(quantities[index], resting->remaining_quantity)) {
                replace(seat,
                        OrderRequest{resting->order_id,
                                     side,
                                     OrderType::Limit,
                                     static_cast<Quantity>(quantities[index]),
                                     resting->price,
                                     TimeInForce::Day,
                                     true});
            }
            continue;
        }
        if (resting) {
            cancel(seat, resting->order_id);
        }
        quotes[index] = 0;
    }
    for (const Side side : kSides) {
        const std::size_t index = index_of(side);
        const std::int64_t quantity = std::min(quantities[index], room(seat, side));
        if (quotes[index] != 0 || quantity <= 0) {
            continue;
        }
        const SubmitResult result = send(seat,
                                         OrderRequest{0,
                                                      side,
                                                      OrderType::Limit,
                                                      static_cast<Quantity>(quantity),
                                                      prices[index],
                                                      TimeInForce::Day,
                                                      true});
        if (result.rested) {
            quotes[index] = result.order_id;
        }
    }
}

void Duel::take(Seat seat, Side side, std::int64_t price, std::int64_t quantity) {
    quantity = std::min(quantity, room(seat, side));
    if (quantity > 0) {
        send(seat,
             OrderRequest{0,
                          side,
                          OrderType::Limit,
                          static_cast<Quantity>(quantity),
                          within_reach(price),
                          TimeInForce::ImmediateOrCancel});
    }
}

DuelAccount Duel::account(Seat seat) const {
    const Holdings& holdings = holdings_[index_of(seat)];
    DuelAccount account;
    account.cash = holdings.cash;
    account.position = holdings.position;
    if (const auto bid = resting_quote(seat, Side::Buy)) {
        account.bid_price = bid->price;
        account.bid_quantity = bid->remaining_quantity;
    }
    if (const auto ask = resting_quote(seat, Side::Sell)) {
        account.ask_price = ask->price;
        account.ask_quantity = ask->remaining_quantity;
    }
    return account;
}

DuelObservation Duel::observe(Seat seat) const {
    return make_observation(market_.feed().depth(market_.symbol(kSymbol)),
                            history_,
                            account(seat),
                            time_left() / kSecond);
}

double Duel::mark() const {
    if (finished()) {
        return static_cast<double>(market_.previous_close(kSymbol).value_or(0));
    }
    const TopOfBook top = market_.feed().top_of_book(market_.symbol(kSymbol));
    if (open() && top.bid_price && top.ask_price) {
        return static_cast<double>(*top.bid_price + *top.ask_price) / 2.0;
    }
    return static_cast<double>(market_.feed().last_price(market_.symbol(kSymbol)).value_or(0));
}

double Duel::value(Seat seat) const {
    const Holdings& holdings = holdings_[index_of(seat)];
    return static_cast<double>(holdings.cash) + (static_cast<double>(holdings.position) * mark());
}

}  // namespace tradematch
