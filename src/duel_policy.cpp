#include "tradematch/duel_policy.hpp"

#include <algorithm>
#include <cmath>
#include <stdexcept>

namespace tradematch {

namespace {

constexpr double kFullPosition = 1'000.0;  // shares
constexpr double kDuration = 180.0;        // seconds
constexpr std::int64_t kThrough = 5;       // ticks past the best price that a trade may go
constexpr std::int64_t kQuoteSize = 300;   // shares

// Brings a number of any size between -1 and 1, and one of size `half` to a half.
double squash(double value, double half) noexcept {
    return value / (std::abs(value) + half);
}

}  // namespace

DuelInputs duel_inputs(const DuelObservation& seen, Side side) {
    const bool buying = side == Side::Buy;
    const double sign = buying ? 1.0 : -1.0;
    const double middle = seen.mids.front();
    DuelInputs inputs{};
    std::size_t count = 0;
    const auto add = [&inputs, &count](double value) {
        inputs.at(count++) = static_cast<float>(value);
    };

    // How far shares are from the middle price, which is as far as can be when there are none.
    const auto distance = [middle](std::int64_t price, std::int64_t quantity) {
        return quantity > 0 ? squash(std::abs(static_cast<double>(price) - middle), 5.0) : 1.0;
    };

    const auto add_levels = [&](const auto& prices, const auto& quantities) {
        for (const std::int64_t quantity : quantities) {
            add(squash(static_cast<double>(quantity), 1'000.0));
        }
        for (std::size_t level = 0; level < DuelObservation::kLevels; ++level) {
            add(distance(prices[level], quantities[level]));
        }
    };
    const auto& own = buying ? seen.bid_quantities : seen.ask_quantities;
    const auto& other = buying ? seen.ask_quantities : seen.bid_quantities;
    add_levels(buying ? seen.bid_prices : seen.ask_prices, own);
    add_levels(buying ? seen.ask_prices : seen.bid_prices, other);

    // How far the best 1, 2, 3, and 10 levels lean: 1 when all their shares are on this side, and -1 when none are.
    std::int64_t ours = 0;
    std::int64_t theirs = 0;
    for (std::size_t level = 0; level < DuelObservation::kLevels; ++level) {
        ours += own[level];
        theirs += other[level];
        if (level < 3 || level + 1 == DuelObservation::kLevels) {
            add(static_cast<double>(ours - theirs) / static_cast<double>(std::max<std::int64_t>(ours + theirs, 1)));
        }
    }

    for (const std::size_t seconds_ago : {1U, 2U, 3U, 5U, 10U, 20U, 29U}) {
        add(squash(sign * (middle - seen.mids.at(seconds_ago)), 10.0));
    }
    const auto add_quote = [&](std::int64_t price, std::int64_t quantity) {
        add(static_cast<double>(quantity) / kFullPosition);
        add(distance(price, quantity));
    };
    const DuelAccount& account = seen.account;
    add_quote(buying ? account.bid_price : account.ask_price, buying ? account.bid_quantity : account.ask_quantity);
    add_quote(buying ? account.ask_price : account.bid_price, buying ? account.ask_quantity : account.bid_quantity);
    const double position = static_cast<double>(account.position) / kFullPosition;
    add(sign * position);
    add(std::abs(position));
    add(static_cast<double>(seen.seconds_left) / kDuration);
    add(squash(static_cast<double>(seen.ask_prices.front() - seen.bid_prices.front()), 2.0));
    return inputs;
}

DuelMove duel_move(std::size_t choice, const DuelObservation& seen) {
    if (choice >= kDuelChoices) {
        throw std::out_of_range("the AI has no such choice");
    }
    if (choice == 0) {
        return DuelMove{};
    }
    const std::int64_t best_bid = seen.bid_prices.front();
    const std::int64_t best_ask = seen.ask_prices.front();
    std::size_t option = choice - 1;
    if (option < kDuelSizes.size()) {
        return DuelMove{DuelMove::Kind::Buy, best_ask + kThrough, kDuelSizes.at(option), 0, 0};
    }
    option -= kDuelSizes.size();
    if (option < kDuelSizes.size()) {
        return DuelMove{DuelMove::Kind::Sell, 0, 0, best_bid - kThrough, kDuelSizes.at(option)};
    }
    option -= kDuelSizes.size();
    const std::size_t bid = option / (1 + kDuelQuotes.size());
    const std::size_t ask = option % (1 + kDuelQuotes.size());
    DuelMove quote{DuelMove::Kind::Quote};
    if (bid > 0) {
        quote.bid_price = best_bid - kDuelQuotes.at(bid - 1);
        quote.bid_quantity = kQuoteSize;
    }
    if (ask > 0) {
        quote.ask_price = best_ask + kDuelQuotes.at(ask - 1);
        quote.ask_quantity = kQuoteSize;
    }
    return quote;
}

}  // namespace tradematch
