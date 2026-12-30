#include "tradematch/duel_game.hpp"

#include <algorithm>
#include <stdexcept>
#include <string_view>

namespace tradematch {

namespace {

constexpr std::string_view kTooMany = "That is as many orders as a game allows.";
constexpr std::string_view kNotYours = "You have no open order with this ID.";

DuelConfig market_of(std::uint64_t seed) {
    DuelConfig config;
    config.market.seed = seed;
    return config;
}

SubmitResult refused(RejectReason reason, std::string_view message) {
    SubmitResult result;
    result.reject_reason = reason;
    result.message = message;
    return result;
}

}  // namespace

DuelGame::DuelGame(std::uint64_t seed, DuelLevel level, DuelListener* listener)
    : ai_(&duel_ai(level)), listener_(listener), duel_(market_of(seed), nullptr, this) {
    let_the_ai_move();
}

void DuelGame::let_the_ai_move() {
    const DuelObservation seen = duel_.observe(Seat::Ai);
    duel_.move(Seat::Ai, duel_move(ai_->choose(seen), seen));
}

void DuelGame::step() {
    if (duel_.finished()) {
        return;
    }
    duel_.step();
    ++steps_;
    if (duel_.open() && steps_ % kStepsPerSecond == 0) {
        let_the_ai_move();
    }
}

void DuelGame::on_trade(Timestamp time, const Trade& trade, std::optional<Seat> buyer, std::optional<Seat> seller) {
    if (buyer) {
        fills_.push_back(Fill{time,
                              *buyer,
                              Side::Buy,
                              trade.price,
                              trade.quantity,
                              trade.buy_order_id,
                              trade.aggressor_side != Side::Buy});
    }
    if (seller) {
        fills_.push_back(Fill{time,
                              *seller,
                              Side::Sell,
                              trade.price,
                              trade.quantity,
                              trade.sell_order_id,
                              trade.aggressor_side != Side::Sell});
    }
    if (listener_ != nullptr) {
        listener_->on_trade(time, trade, buyer, seller);
    }
}

SubmitResult DuelGame::send(Side side, std::int64_t quantity, Price price) {
    if (full()) {
        return refused(RejectReason::InvalidOrderId, kTooMany);
    }
    if (quantity <= 0 || quantity > 2 * duel_.position_limit()) {
        return refused(RejectReason::InvalidQuantity, "An order is for 1 share at least, and 2,000 at most.");
    }
    if (price < 0) {
        return refused(RejectReason::InvalidPrice, "A price is a cent at least.");
    }
    const OrderType type = price == 0 ? OrderType::Market : OrderType::Limit;
    const SubmitResult result =
        duel_.submit(Seat::Player, OrderRequest{0, side, type, static_cast<Quantity>(quantity), price});
    if (result.accepted) {
        orders_.push_back(OpenOrder{result.order_id, side, price, quantity, quantity, duel_.market().now()});
        actions_.push_back(
            Action{steps_, side == Side::Buy ? Action::Kind::Buy : Action::Kind::Sell, quantity, price, 0});
    }
    return result;
}

CancelResult DuelGame::cancel(OrderId order_id) {
    if (full()) {
        return CancelResult{order_id, false, RejectReason::InvalidOrderId, 0, kTooMany};
    }
    const CancelResult result = duel_.cancel(Seat::Player, order_id);
    if (result.cancelled) {
        const auto order = std::ranges::find(orders_, order_id, &OpenOrder::id);
        actions_.push_back(
            Action{steps_, Action::Kind::Cancel, 0, 0, static_cast<std::size_t>(order - orders_.begin())});
    }
    return result;
}

ReplaceResult DuelGame::move(OrderId order_id, Price price) {
    const auto order = std::ranges::find(orders_, order_id, &OpenOrder::id);
    const auto resting = duel_.market().engine().book(duel_.market().symbol(0)).get_order(order_id);
    if (full() || order == orders_.end() || !resting) {
        ReplaceResult result;
        result.order_id = order_id;
        result.reject_reason = full() ? RejectReason::InvalidOrderId : RejectReason::UnknownOrder;
        result.message = full() ? kTooMany : kNotYours;
        return result;
    }
    const ReplaceResult result =
        duel_.replace(Seat::Player,
                      OrderRequest{order_id, order->side, OrderType::Limit, resting->remaining_quantity, price});
    if (result.replaced) {
        order->price = price;
        actions_.push_back(
            Action{steps_, Action::Kind::Move, 0, price, static_cast<std::size_t>(order - orders_.begin())});
    }
    return result;
}

std::vector<DuelGame::OpenOrder> DuelGame::open_orders() const {
    const OrderBook& book = duel_.market().engine().book(duel_.market().symbol(0));
    std::vector<OpenOrder> open;
    for (const OpenOrder& order : orders_) {
        if (const auto resting = book.get_order(order.id)) {
            open.push_back(order);
            open.back().remaining = resting->remaining_quantity;
        }
    }
    return open;
}

bool DuelGame::perform(const Action& action) {
    switch (action.kind) {
        case Action::Kind::Buy:
            return send(Side::Buy, action.quantity, action.price).accepted;
        case Action::Kind::Sell:
            return send(Side::Sell, action.quantity, action.price).accepted;
        case Action::Kind::Cancel:
            return action.order < orders_.size() && cancel(orders_[action.order].id).cancelled;
        case Action::Kind::Move:
            return action.order < orders_.size() && move(orders_[action.order].id, action.price).replaced;
    }
    return false;
}

void DuelGame::replay(std::span<const Action> actions) {
    if (steps_ != 0 || !actions_.empty()) {
        throw std::invalid_argument("a game is replayed from its start");
    }
    for (const Action& action : actions) {
        while (steps_ < action.step && duel_.open()) {
            step();
        }
        if (steps_ != action.step || !duel_.open() || !perform(action)) {
            throw std::invalid_argument("this can't have been a game");
        }
    }
    while (!duel_.finished()) {
        step();
    }
}

}  // namespace tradematch
