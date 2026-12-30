// The WebAssembly side of the browser playground: the market simulator, duels against the AI, and the command line,
// driven from JavaScript.
// Views cross into JavaScript as JSON, which keeps the binding small.
#include "tradematch/book_listener.hpp"
#include "tradematch/cli.hpp"
#include "tradematch/duel.hpp"
#include "tradematch/duel_game.hpp"
#include "tradematch/duel_policy.hpp"
#include "tradematch/market_data.hpp"
#include "tradematch/matching_engine.hpp"
#include "tradematch/simulator.hpp"

#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <iterator>
#include <limits>
#include <memory>
#include <optional>
#include <span>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace {

using tradematch::Side;

void price_or_null(std::ostringstream& json, std::optional<tradematch::Price> price) {
    if (price) {
        json << *price;
    } else {
        json << "null";
    }
}

void levels(std::ostringstream& json, const std::vector<tradematch::DepthLevel>& depth) {
    json << '[';
    for (std::size_t index = 0; index < depth.size(); ++index) {
        json << (index == 0 ? "" : ",") << '[' << depth[index].price << ',' << depth[index].quantity << ','
             << depth[index].order_count << ']';
    }
    json << ']';
}

constexpr tradematch::Timestamp kSecond = 1'000'000'000;
constexpr std::size_t kMaxCandles = 20'000;  // one-second candles sent at most, the newest
constexpr std::size_t kSparkline = 60;       // closing prices of the last minute's candles, for the market watch
constexpr std::size_t kTape = 120;           // prints kept on each symbol's tape
constexpr std::size_t kTapeSent = 60;        // the newest of them sent with each snapshot

// A whole number from JavaScript, or 0, which the engine rejects, for anything that isn't one in range.
template <typename Integer>
Integer whole(const emscripten::val& value) {
    if (!value.isNumber()) {
        return 0;
    }
    const double number = value.as<double>();
    if (!(number >= 0.0 && number <= 1e12) || number != std::floor(number)) {
        return 0;
    }
    return static_cast<Integer>(std::min(number, static_cast<double>(std::numeric_limits<Integer>::max())));
}

tradematch::OrderType order_type(const std::string& name) {
    for (const auto type :
         {tradematch::OrderType::Market, tradematch::OrderType::Stop, tradematch::OrderType::StopLimit}) {
        if (name == tradematch::to_string(type)) {
            return type;
        }
    }
    return tradematch::OrderType::Limit;
}

tradematch::TimeInForce time_in_force(const std::string& name) {
    for (const auto tif : {tradematch::TimeInForce::Day,
                           tradematch::TimeInForce::ImmediateOrCancel,
                           tradematch::TimeInForce::FillOrKill}) {
        if (name == tradematch::to_string(tif)) {
            return tif;
        }
    }
    return tradematch::TimeInForce::GoodTillCancel;
}

void number_or_null(std::ostringstream& json, std::optional<double> value) {
    if (value) {
        json << *value;
    } else {
        json << "null";
    }
}

// What a call auction's uncross would do right now, or null outside one, or while nothing would trade.
void auction(std::ostringstream& json, const tradematch::MarketSimulator& market, tradematch::SymbolId symbol) {
    const auto indicative = market.session() == tradematch::SessionPhase::OpeningAuction ||
                                    market.session() == tradematch::SessionPhase::ClosingAuction
                                ? market.engine().book(symbol).indicative_auction()
                                : std::nullopt;
    if (!indicative) {
        json << "null";
        return;
    }
    json << "{\"price\":" << indicative->price << ",\"matched\":" << indicative->matched_quantity
         << ",\"buy_surplus\":" << indicative->buy_surplus << ",\"sell_surplus\":" << indicative->sell_surplus << '}';
}

// The newest trades of a market, and every auction cross. All the fills of one uncross, at one time and price, are one
// print, however many orders it filled.
class Tape {
public:
    // `mine` is 'B' or 'S' if the visitor bought or sold in the trade, and otherwise 0.
    void add(const tradematch::Trade& trade, tradematch::Timestamp now, char mine) {
        if (trade.auction) {
            if (crosses_.empty() || crosses_.back().time != now) {
                crosses_.push_back(Cross{now, trade.price, 0});
            }
            crosses_.back().volume += trade.quantity;
        }
        if (trade.auction && !prints_.empty() && prints_.back().aggressor == 'X' && prints_.back().time == now &&
            prints_.back().price == trade.price) {
            prints_.back().quantity += trade.quantity;
            ++prints_.back().fills;
            prints_.back().mine = mine != 0 ? mine : prints_.back().mine;
            return;
        }
        const char aggressor = trade.auction ? 'X' : (trade.aggressor_side == Side::Buy ? 'B' : 'S');
        prints_.push_back(Print{++count_, now, trade.price, trade.quantity, aggressor, 1, mine});
        if (prints_.size() > kTape) {
            prints_.pop_front();
        }
    }

    // As two members of a JSON object. The newest prints come last, as [id, time, price, quantity, aggressor, fills,
    // mine]: the aggressor is 'B' or 'S' for the side that took liquidity, or 'X' for an auction's uncross. Every
    // auction cross is [time, price, volume].
    void write_to(std::ostringstream& json) const {
        json << "\"trades\":[";
        const std::size_t first = prints_.size() > kTapeSent ? prints_.size() - kTapeSent : 0;
        for (std::size_t position = first; position < prints_.size(); ++position) {
            const Print& entry = prints_[position];
            json << (position == first ? "" : ",") << '[' << entry.id << ',' << entry.time << ',' << entry.price << ','
                 << entry.quantity << ",\"" << entry.aggressor << "\"," << entry.fills << ",\""
                 << (entry.mine == 0 ? "" : std::string(1, entry.mine)) << "\"]";
        }
        json << "],\"crosses\":[";
        for (std::size_t position = 0; position < crosses_.size(); ++position) {
            const Cross& cross = crosses_[position];
            json << (position == 0 ? "" : ",") << '[' << cross.time << ',' << cross.price << ',' << cross.volume << ']';
        }
        json << ']';
    }

private:
    struct Print {
        std::uint64_t id{};
        tradematch::Timestamp time{};
        tradematch::Price price{};
        tradematch::Volume quantity{};
        char aggressor{};
        std::uint32_t fills{};
        char mine{};  // 'B' or 'S' if the visitor bought or sold in the print
    };
    struct Cross {
        tradematch::Timestamp time{};
        tradematch::Price price{};
        tradematch::Volume volume{};
    };

    std::deque<Print> prints_;
    std::vector<Cross> crosses_;
    std::uint64_t count_{0};
};

// Where the candles to send begin: with the one that starts at `since`, with the oldest kept if `since` is negative,
// and after the newest if it is later than now.
std::ptrdiff_t candles_from(const std::vector<tradematch::Candle>& candles, double since, tradematch::Timestamp now) {
    if (since > static_cast<double>(now)) {
        return std::ssize(candles);
    }
    const auto oldest = std::max<std::ptrdiff_t>(0, std::ssize(candles) - static_cast<std::ptrdiff_t>(kMaxCandles));
    if (since < 0.0) {
        return oldest;
    }
    const auto first =
        std::ranges::lower_bound(candles, static_cast<tradematch::Timestamp>(since), {}, &tradematch::Candle::start);
    return std::max(oldest, first - candles.begin());
}

// The agent-based market of the terminal UI: three stocks trading through opening auctions, continuous trading, and
// closing auctions, day after day. It listens to the exchange's order-level events to keep each stock's tape, where an
// auction's uncross is one print, the day's high, low, volume, and VWAP, and every auction cross, and samples each
// stock's fair value and VWAP once a simulated second.
class LiveMarket final : public tradematch::OrderFeedListener {
public:
    explicit LiveMarket(unsigned seed) {
        config_.seed = seed;
        config_.symbols = {"ACME", "GLOBEX", "INITECH"};
        config_.measure_latency = false;
        simulator_ = std::make_unique<tradematch::MarketSimulator>(config_);
        instruments_.resize(simulator_->symbol_count());
        for (std::size_t index = 0; index < instruments_.size(); ++index) {
            const tradematch::SymbolId id = simulator_->symbol(index);
            if (index_by_symbol_.size() <= id) {
                index_by_symbol_.resize(std::size_t{id} + 1);
            }
            index_by_symbol_[id] = index;
        }
        day_ = simulator_->day();
        simulator_->set_order_listener(this);
    }
    LiveMarket(const LiveMarket&) = delete;
    LiveMarket& operator=(const LiveMarket&) = delete;
    LiveMarket(LiveMarket&&) = delete;
    LiveMarket& operator=(LiveMarket&&) = delete;
    ~LiveMarket() override {
        simulator_->set_order_listener(nullptr);
    }

    // Advances simulated time by `steps` steps of 10 ms each.
    void step(int steps) {
        for (int count = 0; count < steps; ++count) {
            simulator_->step();
            if (simulator_->day() != day_) {
                day_ = simulator_->day();
                for (Instrument& instrument : instruments_) {
                    instrument.day_value = 0.0;
                    instrument.day_volume = 0;
                    instrument.day_high.reset();
                    instrument.day_low.reset();
                }
            }
            // Each second that ends is sampled once: samples[s] holds the values at the end of second s.
            const tradematch::Timestamp second = simulator_->now() / kSecond;
            for (; seconds_sampled_ < second; ++seconds_sampled_) {
                for (std::size_t index = 0; index < instruments_.size(); ++index) {
                    instruments_[index].samples.push_back(Sample{simulator_->fair_value(index), vwap(index)});
                }
            }
        }
    }

    void on_order_events(tradematch::SymbolId symbol,
                         std::span<const tradematch::OrderEvent> /*events*/,
                         std::span<const tradematch::Trade> trades) override {
        Instrument& instrument = instruments_.at(index_by_symbol_.at(symbol));
        const tradematch::Timestamp now = simulator_->now();
        for (const tradematch::Trade& trade : trades) {
            instrument.day_value += static_cast<double>(trade.price) * static_cast<double>(trade.quantity);
            instrument.day_volume += trade.quantity;
            instrument.day_high = std::max(instrument.day_high.value_or(trade.price), trade.price);
            instrument.day_low = std::min(instrument.day_low.value_or(trade.price), trade.price);
            // Both sides can be the visitor's in an auction, where orders trade at one price however they arrived.
            const bool bought = fill(trade, Side::Buy, symbol, now);
            const bool sold = fill(trade, Side::Sell, symbol, now);
            instrument.tape.add(trade, now, bought ? 'B' : (sold ? 'S' : 0));
        }
    }

    // Sends the visitor's order, given as a JavaScript object {side: 'BUY' or 'SELL', type: 'LIMIT', 'MARKET', 'STOP',
    // or 'STOP_LIMIT', quantity, price, stop, tif: 'GTC', 'DAY', 'IOC', or 'FOK', postOnly, display} with prices in
    // ticks, and reports the outcome as JSON. Self-trade prevention cancels the visitor's older order.
    std::string submit(int symbol_index, const emscripten::val& request) {
        const std::size_t index = index_of(symbol_index);
        tradematch::OrderRequest order;
        order.side = request["side"].isString() && request["side"].as<std::string>() == "SELL" ? Side::Sell : Side::Buy;
        order.type = order_type(request["type"].isString() ? request["type"].as<std::string>() : "");
        order.quantity = whole<tradematch::Quantity>(request["quantity"]);
        order.price = whole<tradematch::Price>(request["price"]);
        order.stop_price = whole<tradematch::Price>(request["stop"]);
        order.time_in_force = time_in_force(request["tif"].isString() ? request["tif"].as<std::string>() : "");
        order.post_only = request["postOnly"].isTrue();
        order.display_quantity = whole<tradematch::Quantity>(request["display"]);
        order.owner = simulator_->participant_owner();
        order.self_trade_prevention = tradematch::SelfTradePrevention::CancelOldest;

        // Registered before it is sent, so that the events of its own request already count its fills.
        const tradematch::OrderId id = simulator_->next_order_id();
        orders_[id] = VisitorOrder{id,
                                   index,
                                   order.side,
                                   order.type,
                                   order.time_in_force,
                                   order.quantity,
                                   order.price,
                                   order.stop_price,
                                   order.display_quantity,
                                   simulator_->now(),
                                   0};
        const tradematch::SubmitResult result = simulator_->submit(index, order);
        for (const tradematch::OrderId cancelled : result.self_trade_cancels) {
            finish(cancelled, "self-trade prevention");
        }
        if (!result.accepted) {
            orders_.erase(id);
        }
        std::ostringstream json;
        json << "{\"accepted\":" << (result.accepted ? "true" : "false") << ",\"id\":" << id << ",\"reject\":\""
             << tradematch::to_string(result.reject_reason) << "\",\"message\":\"" << result.message
             << "\",\"filled\":" << result.filled_quantity << ",\"remaining\":" << result.remaining_quantity
             << ",\"rested\":" << (result.rested ? "true" : "false")
             << ",\"pending\":" << (result.pending_trigger ? "true" : "false")
             << ",\"queued\":" << (result.queued_for_auction ? "true" : "false") << '}';
        return json.str();
    }

    // Cancels one of the visitor's orders; any other ID is refused.
    std::string cancel(double order_id) {
        const auto found = orders_.find(order_id >= 0.0 ? static_cast<tradematch::OrderId>(order_id) : 0);
        if (found == orders_.end()) {
            return R"({"cancelled":false,"message":"no working order of yours has this ID"})";
        }
        const tradematch::CancelResult result = simulator_->cancel(found->second.symbol, found->first);
        if (result.cancelled) {
            finish(result.order_id, "cancelled");
        }
        std::ostringstream json;
        json << "{\"cancelled\":" << (result.cancelled ? "true" : "false")
             << ",\"quantity\":" << result.cancelled_quantity << ",\"message\":\"" << result.message << "\"}";
        return json.str();
    }

    // Cancels every working order of the visitor's, and returns how many.
    int cancel_all() {
        std::vector<std::pair<std::size_t, tradematch::OrderId>> working;
        working.reserve(orders_.size());
        for (const auto& [id, order] : orders_) {
            working.emplace_back(order.symbol, id);
        }
        int cancelled = 0;
        for (const auto& [symbol, id] : working) {
            if (simulator_->cancel(symbol, id).cancelled) {
                finish(id, "cancelled");
                ++cancelled;
            }
        }
        return cancelled;
    }

    // Moves a resting limit order of the visitor's to a new price and quantity: a smaller quantity at the same price
    // keeps its place in the queue.
    std::string amend(double order_id, double price, double quantity) {
        const auto found = orders_.find(order_id >= 0.0 ? static_cast<tradematch::OrderId>(order_id) : 0);
        if (found == orders_.end() || found->second.type != tradematch::OrderType::Limit) {
            return R"({"replaced":false,"message":"no resting limit order of yours has this ID"})";
        }
        VisitorOrder& order = found->second;
        tradematch::OrderRequest replacement{order.id,
                                             order.side,
                                             tradematch::OrderType::Limit,
                                             whole<tradematch::Quantity>(emscripten::val(quantity)),
                                             whole<tradematch::Price>(emscripten::val(price)),
                                             order.time_in_force};
        replacement.display_quantity = order.display;
        replacement.owner = simulator_->participant_owner();
        replacement.self_trade_prevention = tradematch::SelfTradePrevention::CancelOldest;
        // The replacement's quantity is what stays open, on top of what has filled so far; its own request may fill
        // more, which the order events count.
        const tradematch::Quantity filled_before = order.filled;
        const tradematch::ReplaceResult result = simulator_->replace(order.symbol, replacement);
        if (result.replaced) {
            order.price = replacement.price;
            order.quantity = filled_before + replacement.quantity;
        }
        std::ostringstream json;
        json << "{\"replaced\":" << (result.replaced ? "true" : "false")
             << ",\"kept_priority\":" << (result.priority_kept ? "true" : "false") << ",\"message\":\""
             << result.message << "\"}";
        return json.str();
    }

    // The visitor's working orders, and the fills and finished orders since the last call, as JSON.
    std::string account() {
        std::vector<std::pair<tradematch::OrderId, const char*>> gone;
        std::ostringstream json;
        json << "{\"owner\":" << simulator_->participant_owner() << ",\"orders\":[";
        bool first = true;
        for (const auto& [id, order] : orders_) {
            const tradematch::OrderBook& book = simulator_->engine().book(simulator_->symbol(order.symbol));
            const auto resting = book.get_order(id);
            const char* status = resting                             ? "resting"
                                 : book.has_stop_order(id)           ? "stop"
                                 : book.has_auction_market_order(id) ? "queued"
                                                                     : nullptr;
            if (status == nullptr) {
                gone.emplace_back(id, order.filled >= order.quantity ? "filled" : "expired");
                continue;
            }
            const tradematch::Quantity remaining =
                resting ? resting->remaining_quantity : order.quantity - std::min(order.filled, order.quantity);
            json << (first ? "" : ",") << '[' << id << ',' << order.symbol << ",\"" << tradematch::to_string(order.side)
                 << "\",\"" << tradematch::to_string(order.type) << "\",\""
                 << tradematch::to_string(order.time_in_force) << "\"," << order.quantity << ',' << order.price << ','
                 << order.stop << ',' << order.display << ',' << order.filled << ',' << remaining << ",\"" << status
                 << "\"," << order.time << ']';
            first = false;
        }
        for (const auto& [id, reason] : gone) {
            finish(id, reason);
        }
        json << "],\"fills\":[";
        for (std::size_t position = 0; position < fills_.size(); ++position) {
            const VisitorFill& fill = fills_[position];
            json << (position == 0 ? "" : ",") << '[' << fill.id << ',' << fill.time << ',' << fill.symbol << ','
                 << fill.order << ",\"" << tradematch::to_string(fill.side) << "\"," << fill.price << ','
                 << fill.quantity << ",\"" << fill.liquidity << "\"]";
        }
        json << "],\"done\":[";
        for (std::size_t position = 0; position < done_.size(); ++position) {
            const Finished& order = done_[position];
            json << (position == 0 ? "" : ",") << '[' << order.id << ',' << order.symbol << ",\""
                 << tradematch::to_string(order.side) << "\"," << order.quantity << ',' << order.filled << ",\""
                 << order.reason << "\"]";
        }
        json << "]}";
        fills_.clear();
        done_.clear();
        return json.str();
    }

    // The shape of the simulated day, as JSON.
    std::string config() const {
        std::ostringstream json;
        json << "{\"step\":" << config_.step << ",\"phases\":[[\"OPENING AUCTION\"," << config_.opening_auction
             << "],[\"CONTINUOUS\"," << config_.continuous << "],[\"CLOSING AUCTION\"," << config_.closing_auction
             << "],[\"CLOSED\"," << config_.closed << "]]}";
        return json.str();
    }

    // One symbol's view as JSON: the session, every symbol's summary, the top `depth` levels of each side, the
    // indicative uncross during an auction, recent trades, the auction crosses, and its one-second candles from the one
    // starting at `since` on: all of them if `since` is negative, and none if it is later than now.
    std::string snapshot(int symbol_index, int depth, double since) const {
        const std::size_t index =
            std::min(static_cast<std::size_t>(std::max(symbol_index, 0)), simulator_->symbol_count() - 1);
        const tradematch::SymbolId symbol = simulator_->symbol(index);
        const tradematch::MarketDataFeed& feed = simulator_->feed();
        const Instrument& instrument = instruments_[index];
        const auto rows = static_cast<std::size_t>(std::max(depth, 1));
        const tradematch::SimulationStats& stats = simulator_->stats();

        std::ostringstream json;
        json << "{\"time\":" << simulator_->now() << ",\"day\":" << simulator_->day() << ",\"phase\":\""
             << tradematch::to_string(simulator_->session())
             << "\",\"phase_left\":" << simulator_->phase_time_remaining() << ",\"symbol\":\""
             << simulator_->engine().symbol_name(symbol) << "\",\"symbols\":[";
        for (std::size_t other = 0; other < simulator_->symbol_count(); ++other) {
            json << (other == 0 ? "" : ",") << '"' << simulator_->engine().symbol_name(simulator_->symbol(other))
                 << '"';
        }
        json << "],\"watch\":[";
        for (std::size_t other = 0; other < simulator_->symbol_count(); ++other) {
            watch(json, other);
            json << (other + 1 < simulator_->symbol_count() ? "," : "");
        }
        json << "],\"auction\":";
        auction(json, *simulator_, symbol);
        json << ",\"last\":";
        price_or_null(json, feed.last_price(symbol));
        json << ",\"fair\":" << simulator_->fair_value(index) << ",\"vwap\":";
        number_or_null(json, vwap(index));
        json << ",\"volume\":" << feed.traded_volume(symbol)
             << ",\"orders\":" << simulator_->engine().book(symbol).order_count() << ",\"bids\":";
        levels(json, feed.depth(symbol).levels(tradematch::Side::Buy, rows));
        json << ",\"asks\":";
        levels(json, feed.depth(symbol).levels(tradematch::Side::Sell, rows));

        json << ',';
        instrument.tape.write_to(json);

        // One-second candles as [start, open, high, low, close, volume, fair value, day VWAP], the fair value and
        // VWAP as of the candle's end.
        const auto& candles = feed.candles(symbol).candles();
        const auto first = candles.begin() + candles_from(candles, since, simulator_->now());
        json << ",\"candles\":[";
        for (auto candle = first; candle != candles.end(); ++candle) {
            const auto second = static_cast<std::size_t>(candle->start / kSecond);
            const bool sampled = second < instrument.samples.size();
            json << (candle == first ? "" : ",") << '[' << candle->start << ',' << candle->open << ',' << candle->high
                 << ',' << candle->low << ',' << candle->close << ',' << candle->volume << ','
                 << (sampled ? instrument.samples[second].fair : simulator_->fair_value(index)) << ',';
            number_or_null(json, sampled ? instrument.samples[second].vwap : vwap(index));
            json << ']';
        }
        json << "],\"requests\":" << stats.requests << ",\"trade_count\":" << stats.trades
             << ",\"auctions\":" << stats.auctions << ",\"stops\":" << stats.stops_triggered << '}';
        return json.str();
    }

private:
    // A symbol's summary for the market watch: its name, last price, day open, previous close, the day's high, low,
    // and volume, and the closes of its last minute of candles.
    void watch(std::ostringstream& json, std::size_t index) const {
        const tradematch::SymbolId symbol = simulator_->symbol(index);
        const Instrument& instrument = instruments_[index];
        json << "{\"symbol\":\"" << simulator_->engine().symbol_name(symbol) << "\",\"last\":";
        price_or_null(json, simulator_->feed().last_price(symbol));
        json << ",\"open\":";
        price_or_null(json, simulator_->day_open(index));
        json << ",\"previous_close\":";
        price_or_null(json, simulator_->previous_close(index));
        json << ",\"high\":";
        price_or_null(json, instrument.day_high);
        json << ",\"low\":";
        price_or_null(json, instrument.day_low);
        json << ",\"volume\":" << instrument.day_volume << ",\"spark\":[";
        const auto& candles = simulator_->feed().candles(symbol).candles();
        const std::size_t first = candles.size() > kSparkline ? candles.size() - kSparkline : 0;
        for (std::size_t position = first; position < candles.size(); ++position) {
            json << (position == first ? "" : ",") << candles[position].close;
        }
        json << "]}";
    }

    struct Sample {
        tradematch::Price fair{};
        std::optional<double> vwap;
    };
    struct VisitorOrder {
        tradematch::OrderId id{};
        std::size_t symbol{};
        Side side{Side::Buy};
        tradematch::OrderType type{tradematch::OrderType::Limit};
        tradematch::TimeInForce time_in_force{tradematch::TimeInForce::GoodTillCancel};
        tradematch::Quantity quantity{};
        tradematch::Price price{};
        tradematch::Price stop{};
        tradematch::Quantity display{};
        tradematch::Timestamp time{};
        tradematch::Quantity filled{};
    };
    struct VisitorFill {
        std::uint64_t id{};
        tradematch::Timestamp time{};
        std::size_t symbol{};
        tradematch::OrderId order{};
        Side side{Side::Buy};
        tradematch::Price price{};
        tradematch::Quantity quantity{};
        char liquidity{};  // 'M' made liquidity, 'T' took it, 'A' traded in an auction's uncross
    };
    struct Finished {
        tradematch::OrderId id{};
        std::size_t symbol{};
        Side side{Side::Buy};
        tradematch::Quantity quantity{};
        tradematch::Quantity filled{};
        const char* reason{};
    };
    struct Instrument {
        double day_value{0.0};
        tradematch::Volume day_volume{0};
        std::optional<tradematch::Price> day_high;
        std::optional<tradematch::Price> day_low;
        std::vector<Sample> samples;  // by second
        Tape tape;
    };

    // The day's volume-weighted average price so far, in ticks to two decimals, or nothing before its first trade.
    std::optional<double> vwap(std::size_t index) const {
        const Instrument& instrument = instruments_[index];
        if (instrument.day_volume == 0) {
            return std::nullopt;
        }
        return std::round(instrument.day_value / static_cast<double>(instrument.day_volume) * 100.0) / 100.0;
    }

    // Records a trade's fill of one of the visitor's orders on `side`; returns whether there was one.
    bool fill(const tradematch::Trade& trade, Side side, tradematch::SymbolId symbol, tradematch::Timestamp now) {
        const auto found = orders_.find(side == Side::Buy ? trade.buy_order_id : trade.sell_order_id);
        if (found == orders_.end()) {
            return false;
        }
        found->second.filled += trade.quantity;
        const char liquidity = trade.auction ? 'A' : (trade.aggressor_side == side ? 'T' : 'M');
        fills_.push_back(VisitorFill{++fill_count_,
                                     now,
                                     index_by_symbol_.at(symbol),
                                     found->first,
                                     side,
                                     trade.price,
                                     trade.quantity,
                                     liquidity});
        return true;
    }

    // Moves one of the visitor's orders from the working ones to the finished ones.
    void finish(tradematch::OrderId id, const char* reason) {
        const auto found = orders_.find(id);
        if (found != orders_.end()) {
            const VisitorOrder& order = found->second;
            done_.push_back(Finished{id, order.symbol, order.side, order.quantity, order.filled, reason});
            orders_.erase(found);
        }
    }

    std::size_t index_of(int symbol_index) const {
        return std::min(static_cast<std::size_t>(std::max(symbol_index, 0)), simulator_->symbol_count() - 1);
    }

    tradematch::SimulationConfig config_;
    std::unique_ptr<tradematch::MarketSimulator> simulator_;
    std::vector<Instrument> instruments_;
    std::vector<std::size_t> index_by_symbol_;
    int day_{0};
    tradematch::Timestamp seconds_sampled_{0};
    std::unordered_map<tradematch::OrderId, VisitorOrder> orders_;  // the visitor's working orders
    std::vector<VisitorFill> fills_;                                // their fills since the last account()
    std::vector<Finished> done_;                                    // orders finished since then
    std::uint64_t fill_count_{0};
};

tradematch::DuelLevel level_of(const std::string& name) {
    for (const auto& [known, level] : {std::pair{"easy", tradematch::DuelLevel::Easy},
                                       std::pair{"medium", tradematch::DuelLevel::Medium},
                                       std::pair{"hard", tradematch::DuelLevel::Hard}}) {
        if (name == known) {
            return level;
        }
    }
    throw std::invalid_argument("the AI has no such level");
}

// A duel against the AI. The page gets what a player may know and nothing more: the market as its public feed shows it,
// the player's own orders and fills, and what both sides are worth. The fair value isn't here to be looked up, and the
// AI's fills only are once the game is finished.
class LiveDuel final : public tradematch::DuelListener {
public:
    LiveDuel(unsigned seed, const std::string& level) : game_(seed, level_of(level), this) {
        keep_score();
    }

    void on_trade(tradematch::Timestamp time,
                  const tradematch::Trade& trade,
                  std::optional<tradematch::Seat> buyer,
                  std::optional<tradematch::Seat> seller) override {
        const bool bought = buyer == tradematch::Seat::Player;
        const bool sold = seller == tradematch::Seat::Player;
        tape_.add(trade, time, bought ? 'B' : (sold ? 'S' : 0));
    }

    // Advances the game by `steps` steps of 10 ms each.
    void step(int steps) {
        for (int count = 0; count < steps && !game_.duel().finished(); ++count) {
            game_.step();
            const tradematch::Duel& duel = game_.duel();
            if (duel.finished() || (duel.open() && duel.time_left() % kSecond == 0)) {
                keep_score();
            }
        }
    }

    // Orders shares: at once if the price is 0, and otherwise at that price or better.
    std::string send(const std::string& side, double quantity, double price) {
        const tradematch::SubmitResult result = game_.send(side == "SELL" ? Side::Sell : Side::Buy,
                                                           whole<std::int64_t>(emscripten::val(quantity)),
                                                           whole<tradematch::Price>(emscripten::val(price)));
        std::ostringstream json;
        json << "{\"accepted\":" << (result.accepted ? "true" : "false") << ",\"id\":" << result.order_id
             << ",\"message\":\"" << result.message << "\",\"filled\":" << result.filled_quantity
             << ",\"rested\":" << (result.rested ? "true" : "false") << '}';
        return json.str();
    }

    std::string cancel(double order_id) {
        const tradematch::CancelResult result = game_.cancel(whole<tradematch::OrderId>(emscripten::val(order_id)));
        return answer(result.cancelled, result.message);
    }

    // Cancels all of the player's open orders, and returns how many.
    int cancel_all() {
        int cancelled = 0;
        for (const auto& order : game_.open_orders()) {
            cancelled += game_.cancel(order.id).cancelled ? 1 : 0;
        }
        return cancelled;
    }

    std::string move(double order_id, double price) {
        const tradematch::ReplaceResult result = game_.move(whole<tradematch::OrderId>(emscripten::val(order_id)),
                                                            whole<tradematch::Price>(emscripten::val(price)));
        return answer(result.replaced, result.message);
    }

    // The market, as LiveMarket shows one, and the game: the time left until the bell, what both sides are worth, what
    // the player holds, their open orders, and their fills since the last call.
    std::string snapshot(int depth, double since) {
        const tradematch::Duel& duel = game_.duel();
        const tradematch::MarketSimulator& market = duel.market();
        const tradematch::SymbolId symbol = market.symbol(0);
        const tradematch::MarketDataFeed& feed = market.feed();
        const auto rows = static_cast<std::size_t>(std::max(depth, 1));
        std::ostringstream json;
        json << "{\"time\":" << market.now() << ",\"left\":" << duel.time_left() << ",\"phase\":\""
             << tradematch::to_string(market.session()) << "\",\"open\":" << (duel.open() ? "true" : "false")
             << ",\"finished\":" << (duel.finished() ? "true" : "false") << ",\"symbol\":\""
             << market.engine().symbol_name(symbol) << "\",\"auction\":";
        auction(json, market, symbol);
        json << ",\"last\":";
        price_or_null(json, feed.last_price(symbol));
        json << ",\"bids\":";
        levels(json, feed.depth(symbol).levels(Side::Buy, rows));
        json << ",\"asks\":";
        levels(json, feed.depth(symbol).levels(Side::Sell, rows));
        json << ',';
        tape_.write_to(json);

        // One-second candles as [start, open, high, low, close, volume].
        const auto& candles = feed.candles(symbol).candles();
        const auto first = candles.begin() + candles_from(candles, since, market.now());
        json << ",\"candles\":[";
        for (auto candle = first; candle != candles.end(); ++candle) {
            json << (candle == first ? "" : ",") << '[' << candle->start << ',' << candle->open << ',' << candle->high
                 << ',' << candle->low << ',' << candle->close << ',' << candle->volume << ']';
        }

        const tradematch::DuelAccount account = duel.account(tradematch::Seat::Player);
        json << "],\"you\":{\"value\":" << worth(tradematch::Seat::Player) << ",\"position\":" << account.position
             << ",\"buy_room\":" << duel.room(tradematch::Seat::Player, Side::Buy)
             << ",\"sell_room\":" << duel.room(tradematch::Seat::Player, Side::Sell)
             << "},\"ai\":{\"value\":" << worth(tradematch::Seat::Ai) << "},\"orders\":[";
        // In the form of LiveMarket::account(), which the page's chart and order book draw.
        bool some = false;
        for (const auto& order : game_.open_orders()) {
            json << (std::exchange(some, true) ? "," : "") << '[' << order.id << ",0,\""
                 << tradematch::to_string(order.side) << "\",\"LIMIT\",\"GTC\"," << order.quantity << ',' << order.price
                 << ",0,0," << order.quantity - order.remaining << ',' << order.remaining << ",\"resting\","
                 << order.time << ']';
        }
        json << "],\"fills\":";
        fills(json, tradematch::Seat::Player, std::exchange(told_, game_.fills().size()));
        json << '}';
        return json.str();
    }

    // What both sides were worth at the start and after every second since, in cents: [[yours, the AI's], ...].
    std::string scores() const {
        std::ostringstream json;
        json << '[';
        for (std::size_t second = 0; second < scores_.size(); ++second) {
            json << (second == 0 ? "" : ",") << '[' << scores_[second].first << ',' << scores_[second].second << ']';
        }
        json << ']';
        return json.str();
    }

    // How the game ended, once it has: the closing price, what each side held at the bell, and the AI's fills.
    std::string result() const {
        const tradematch::Duel& duel = game_.duel();
        if (!duel.finished()) {
            return "null";
        }
        std::ostringstream json;
        json << "{\"close\":" << static_cast<tradematch::Price>(duel.mark());
        for (const auto& [name, seat] :
             {std::pair{"you", tradematch::Seat::Player}, std::pair{"ai", tradematch::Seat::Ai}}) {
            json << ",\"" << name << "\":{\"value\":" << worth(seat) << ",\"position\":" << duel.account(seat).position
                 << '}';
        }
        json << ",\"ai_fills\":";
        fills(json, tradematch::Seat::Ai, 0);
        json << '}';
        return json.str();
    }

    // Everything the player did, for replayDuel() to work the score out again from: ["B" or "S", step, shares, price],
    // ["X", step, order] for a cancel, and ["M", step, order, price] for a move. Orders are counted from 0.
    std::string record() const {
        std::ostringstream json;
        json << '[';
        for (std::size_t index = 0; index < game_.actions().size(); ++index) {
            const tradematch::DuelGame::Action& action = game_.actions()[index];
            json << (index == 0 ? "" : ",") << "[\"" << kActions.at(static_cast<std::size_t>(action.kind)) << "\","
                 << action.step;
            switch (action.kind) {
                case Kind::Buy:
                case Kind::Sell:
                    json << ',' << action.quantity << ',' << action.price << ']';
                    break;
                case Kind::Cancel:
                    json << ',' << action.order << ']';
                    break;
                case Kind::Move:
                    json << ',' << action.order << ',' << action.price << ']';
                    break;
            }
        }
        json << ']';
        return json.str();
    }

    // Plays a recorded game again, and returns what both sides end with and the closing price, or {"error": ...} if the
    // record can't be one of a game.
    static std::string replay(unsigned seed, const std::string& level, const emscripten::val& record) {
        try {
            tradematch::DuelGame game(seed, level_of(level));
            game.replay(actions_of(record));
            std::ostringstream json;
            json << "{\"you\":" << std::llround(game.duel().value(tradematch::Seat::Player))
                 << ",\"ai\":" << std::llround(game.duel().value(tradematch::Seat::Ai))
                 << ",\"close\":" << std::llround(game.duel().mark()) << '}';
            return json.str();
        } catch (const std::invalid_argument& error) {
            return std::string(R"({"error":")") + error.what() + "\"}";
        }
    }

private:
    using Kind = tradematch::DuelGame::Action::Kind;
    static constexpr std::array<const char*, 4> kActions{"B", "S", "X", "M"};  // by Kind

    static std::vector<tradematch::DuelGame::Action> actions_of(const emscripten::val& record) {
        if (!record.isArray() || record["length"].as<std::size_t>() > tradematch::DuelGame::kMaxActions) {
            throw std::invalid_argument("a game is a list of what was done in it, of a thousand things at most");
        }
        std::vector<tradematch::DuelGame::Action> actions;
        for (std::size_t index = 0; index < record["length"].as<std::size_t>(); ++index) {
            const emscripten::val entry = record[index];
            const std::string name = entry.isArray() && entry[0].isString() ? entry[0].as<std::string>() : "";
            const auto known = std::ranges::find(kActions, name);
            if (known == kActions.end()) {
                throw std::invalid_argument("a game has something in it that nobody can do");
            }
            tradematch::DuelGame::Action action;
            action.kind = static_cast<Kind>(known - kActions.begin());
            action.step = whole<std::int64_t>(entry[1]);
            if (action.kind == Kind::Buy || action.kind == Kind::Sell) {
                action.quantity = whole<std::int64_t>(entry[2]);
            } else {
                action.order = whole<std::size_t>(entry[2]);
            }
            if (action.kind != Kind::Cancel) {
                action.price = whole<tradematch::Price>(entry[3]);
            }
            actions.push_back(action);
        }
        return actions;
    }

    static std::string answer(bool done, std::string_view message) {
        std::ostringstream json;
        json << "{\"done\":" << (done ? "true" : "false") << ",\"message\":\"" << message << "\"}";
        return json.str();
    }

    long long worth(tradematch::Seat seat) const {
        return std::llround(game_.duel().value(seat));
    }

    void keep_score() {
        scores_.emplace_back(worth(tradematch::Seat::Player), worth(tradematch::Seat::Ai));
    }

    // A side's fills, from the one at `from` on, in the form of LiveMarket::account().
    void fills(std::ostringstream& json, tradematch::Seat seat, std::size_t from) const {
        bool some = false;
        json << '[';
        for (std::size_t index = from; index < game_.fills().size(); ++index) {
            const tradematch::DuelGame::Fill& fill = game_.fills()[index];
            if (fill.seat == seat) {
                json << (std::exchange(some, true) ? "," : "") << '[' << index << ',' << fill.time << ",0,"
                     << fill.order_id << ",\"" << tradematch::to_string(fill.side) << "\"," << fill.price << ','
                     << fill.quantity << ",\"" << (fill.made ? 'M' : 'T') << "\"]";
            }
        }
        json << ']';
    }

    Tape tape_;
    std::vector<std::pair<long long, long long>> scores_;  // by second
    std::size_t told_{0};                                  // fills the page has been told of
    tradematch::DuelGame game_;                            // last, since the tape hears of its trades while it is made
};

// The interactive command line: one interpreter that keeps its state from command to command.
class Terminal {
public:
    Terminal() : interpreter_(std::make_unique<tradematch::CommandInterpreter>(output_)) {}

    // Runs one command and returns what it printed. After quit, the next command starts a fresh session.
    std::string run(const std::string& line) {
        output_.str({});
        output_.clear();
        if (!interpreter_->execute(line)) {
            interpreter_ = std::make_unique<tradematch::CommandInterpreter>(output_);
            output_ << "(a new session starts)\n";
        }
        return output_.str();
    }

private:
    std::ostringstream output_;
    std::unique_ptr<tradematch::CommandInterpreter> interpreter_;
};

std::string run_script(const std::string& script) {
    return tradematch::run_script(script);
}

}  // namespace

EMSCRIPTEN_BINDINGS(tradematch) {
    emscripten::class_<LiveMarket>("LiveMarket")
        .constructor<unsigned>()
        .function("step", &LiveMarket::step)
        .function("config", &LiveMarket::config)
        .function("snapshot", &LiveMarket::snapshot)
        .function("submit", &LiveMarket::submit)
        .function("cancel", &LiveMarket::cancel)
        .function("cancelAll", &LiveMarket::cancel_all)
        .function("amend", &LiveMarket::amend)
        .function("account", &LiveMarket::account);
    emscripten::class_<LiveDuel>("LiveDuel")
        .constructor<unsigned, const std::string&>()
        .function("step", &LiveDuel::step)
        .function("snapshot", &LiveDuel::snapshot)
        .function("send", &LiveDuel::send)
        .function("cancel", &LiveDuel::cancel)
        .function("cancelAll", &LiveDuel::cancel_all)
        .function("move", &LiveDuel::move)
        .function("scores", &LiveDuel::scores)
        .function("result", &LiveDuel::result)
        .function("record", &LiveDuel::record);
    // A score is worked out from what the player did, never taken from the page.
    emscripten::function("replayDuel", &LiveDuel::replay);
    emscripten::class_<Terminal>("Terminal").constructor<>().function("run", &Terminal::run);
    // The same transcript the native command line produces for a script, so the golden scenarios can be checked
    // against the WebAssembly build too.
    emscripten::function("runScript", &run_script);
}
