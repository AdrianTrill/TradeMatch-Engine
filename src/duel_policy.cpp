#include "tradematch/duel_policy.hpp"

#include <algorithm>
#include <cmath>
#include <iterator>
#include <stdexcept>

namespace tradematch {

namespace {

constexpr double kFullPosition = 1'000.0;   // shares
constexpr double kDuration = 180.0;         // seconds
constexpr std::int64_t kThrough = 5;        // ticks past the best price that a trade may go
constexpr std::int64_t kQuoteSize = 1'000;  // shares

// Brings a number of any size between -1 and 1, and one of size `half` to a half.
double squash(double value, double half) noexcept {
    return value / (std::abs(value) + half);
}

// One layer of the network, whose weights it takes from the front of `weights`. Every output is added up in the order
// of the inputs, so that its rounding doesn't depend on how a compiler arranges the loops.
template <std::size_t Outputs, std::size_t Inputs>
std::array<float, Outputs> layer(const std::array<float, Inputs>& inputs, std::span<const float>& weights) {
    std::array<float, Outputs> outputs{};
    for (const float input : inputs) {
        for (std::size_t output = 0; output < Outputs; ++output) {
            outputs[output] += input * weights[output];
        }
        weights = weights.subspan(Outputs);
    }
    for (std::size_t output = 0; output < Outputs; ++output) {
        outputs[output] += weights[output];
    }
    weights = weights.subspan(Outputs);
    return outputs;
}

template <std::size_t Size>
std::array<float, Size> positive_part(std::array<float, Size> values) {
    for (float& value : values) {
        value = std::max(value, 0.0F);
    }
    return values;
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
    // With nobody left on a side of the book, there is no best price to quote near, and no quote there either.
    DuelMove quote{DuelMove::Kind::Quote};
    if (bid > 0 && best_bid > 0) {
        quote.bid_price = best_bid - kDuelQuotes.at(bid - 1);
        quote.bid_quantity = kQuoteSize;
    }
    if (ask > 0 && best_ask > 0) {
        quote.ask_price = best_ask + kDuelQuotes.at(ask - 1);
        quote.ask_quantity = kQuoteSize;
    }
    return quote;
}

DuelPolicy::DuelPolicy(std::span<const std::int16_t> weights) {
    if (weights.size() != kWeights) {
        throw std::invalid_argument("the AI's network doesn't have this many weights");
    }
    weights_.reserve(kWeights);
    for (const std::int16_t weight : weights) {
        weights_.push_back(static_cast<float>(weight) / 4'096.0F);
    }
}

std::array<float, kDuelChoices> DuelPolicy::scores(const DuelObservation& seen) const {
    const auto judge = [this, &seen](Side side) {
        std::span<const float> weights = weights_;
        const auto first = positive_part(layer<kHidden>(duel_inputs(seen, side), weights));
        const auto second = positive_part(layer<kHidden>(first, weights));
        return layer<kOutputs>(second, weights);
    };
    const std::array<float, kOutputs> buyer = judge(Side::Buy);
    const std::array<float, kOutputs> seller = judge(Side::Sell);

    // In the order of duel_move(): wait, buy, sell, and every bid with every ask.
    constexpr std::size_t kSizes = kDuelSizes.size();
    constexpr std::size_t kQuotes = 1 + kDuelQuotes.size();
    std::array<float, kDuelChoices> scores{};
    scores[0] = buyer[0] + seller[0];
    std::copy_n(std::next(buyer.begin()), kSizes, std::next(scores.begin()));
    std::copy_n(std::next(seller.begin()), kSizes, std::next(scores.begin(), 1 + kSizes));
    for (std::size_t bid = 0; bid < kQuotes; ++bid) {
        for (std::size_t ask = 0; ask < kQuotes; ++ask) {
            scores[1 + (2 * kSizes) + (bid * kQuotes) + ask] = buyer[1 + kSizes + bid] + seller[1 + kSizes + ask];
        }
    }
    return scores;
}

std::size_t DuelPolicy::choose(const DuelObservation& seen) const {
    const auto all = scores(seen);
    return static_cast<std::size_t>(std::ranges::max_element(all) - all.begin());
}

}  // namespace tradematch
