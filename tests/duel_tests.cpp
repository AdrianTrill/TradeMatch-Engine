#include "tradematch/duel.hpp"
#include "tradematch/duel_batch.hpp"
#include "tradematch/duel_game.hpp"
#include "tradematch/duel_policy.hpp"
#include "tradematch/journal.hpp"
#include "tradematch/snapshot.hpp"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <exception>
#include <filesystem>
#include <functional>
#include <iostream>
#include <map>
#include <numeric>
#include <optional>
#include <random>
#include <stdexcept>
#include <string>
#include <system_error>
#include <utility>
#include <vector>

namespace {

using tradematch::Duel;
using tradematch::DuelAccount;
using tradematch::DuelBatch;
using tradematch::DuelConfig;
using tradematch::DuelGame;
using tradematch::DuelMove;
using tradematch::DuelObservation;
using tradematch::OrderId;
using tradematch::OrderRequest;
using tradematch::OrderType;
using tradematch::Price;
using tradematch::Quantity;
using tradematch::Seat;
using tradematch::Side;
using tradematch::TimeInForce;

class TestFailure : public std::runtime_error {
public:
    using std::runtime_error::runtime_error;
};

void expect(bool condition, const std::string& message) {
    if (!condition) {
        throw TestFailure(message);
    }
}

template <typename Exception>
bool throws(const std::function<void()>& action) {
    try {
        action();
    } catch (const Exception&) {
        return true;
    }
    return false;
}

constexpr tradematch::Timestamp kSecond = 1'000'000'000;
constexpr std::array kSeats = {Seat::Player, Seat::Ai};

DuelConfig game(std::uint64_t seed, int seconds = 180) {
    DuelConfig config;
    config.market.seed = seed;
    config.duration = seconds * kSecond;
    return config;
}

// The same game, with moves that arrive at once, to see what each does.
DuelConfig at_once(DuelConfig config) {
    config.reaction = 0;
    return config;
}

const tradematch::OrderBook& book_of(const Duel& duel) {
    return duel.market().engine().book(duel.market().symbol(0));
}

tradematch::OwnerId owner_of(const Duel& duel, Seat seat) {
    return duel.market().participant_owner() + static_cast<tradematch::OwnerId>(seat);
}

// The orders a seat has resting at a price.
std::vector<tradematch::RestingOrderView> orders_of(const Duel& duel, Seat seat, Side side, Price price) {
    auto orders = book_of(duel).get_orders_at_level(side, price);
    std::erase_if(orders, [&](const auto& order) { return order.owner != owner_of(duel, seat); });
    return orders;
}

DuelMove quotes(Price bid, Price ask, std::int64_t quantity) {
    return DuelMove{DuelMove::Kind::Quote, bid, quantity, ask, quantity};
}

// A file in the temporary directory, removed when it goes out of scope.
class TempFile {
public:
    TempFile()
        : path_(std::filesystem::temp_directory_path() /
                ("tradematch-duel-test-" + std::to_string(std::random_device{}()) + ".tmj")) {}
    TempFile(const TempFile&) = delete;
    TempFile& operator=(const TempFile&) = delete;
    TempFile(TempFile&&) = delete;
    TempFile& operator=(TempFile&&) = delete;
    ~TempFile() {
        std::error_code ignored;
        std::filesystem::remove(path_, ignored);
    }

    const std::filesystem::path& path() const {
        return path_;
    }

private:
    std::filesystem::path path_;
};

// Both seats playing at random: every kind of move, and orders of every type sent by hand, replaced, and cancelled.
class RandomPlay {
public:
    explicit RandomPlay(std::uint64_t seed) : rng_(seed) {}

    void move(Duel& duel, Seat seat) {
        const Price around = middle(duel);
        DuelMove move{static_cast<DuelMove::Kind>(below(4)), 0, 0, 0, 0};
        move.bid_price = around - below(6) + 2;
        move.ask_price = around + below(6) - 2;
        move.bid_quantity = 100 * below(6);
        move.ask_quantity = 100 * below(6);
        expect(duel.move(seat, move), "A seat should be able to move once a second.");
    }

    void send(Duel& duel, Seat seat) {
        std::vector<OrderId>& sent = sent_.at(static_cast<std::size_t>(seat));
        const Side side = below(2) == 0 ? Side::Buy : Side::Sell;
        const Price away = side == Side::Buy ? -1 : 1;
        const Price around = middle(duel);
        OrderRequest order{0, side, OrderType::Limit, static_cast<Quantity>(100 * (1 + below(8))), around};
        switch (below(6)) {
            case 0:
                order.type = OrderType::Market;
                order.price = 0;
                break;
            case 1:
                order.type = OrderType::Stop;
                order.stop_price = around - away * (3 + below(10));
                order.price = 0;
                break;
            case 2:
                order.price += away * below(8);
                order.display_quantity = 100;
                break;
            case 3:
                order.price -= away * 2;
                order.time_in_force = TimeInForce::ImmediateOrCancel;
                break;
            default:
                order.price += away * below(8);
                break;
        }
        if (!sent.empty() && below(3) == 0) {
            const OrderId old = sent.at(static_cast<std::size_t>(below(static_cast<std::int64_t>(sent.size()))));
            if (below(2) == 0) {
                duel.cancel(seat, old);
            } else {
                duel.replace(seat, OrderRequest{old, side, OrderType::Limit, order.quantity, around + away});
            }
            return;
        }
        const auto result = duel.submit(seat, order);
        if (result.accepted) {
            sent.push_back(result.order_id);
        } else {
            ++refused_;
        }
    }

    int refused() const {
        return refused_;
    }

private:
    std::int64_t below(std::int64_t count) {
        return static_cast<std::int64_t>(rng_() % static_cast<std::uint64_t>(count));
    }

    static Price middle(const Duel& duel) {
        return static_cast<Price>(duel.mark());
    }

    std::mt19937_64 rng_;
    std::array<std::vector<OrderId>, 2> sent_;
    int refused_{0};
};

void test_both_sides_start_level_and_trade_until_the_bell() {
    Duel duel(at_once(game(5, 20)));
    expect(duel.open() && !duel.finished() && duel.time_left() == 20 * kSecond, "A duel starts with its time ahead.");
    for (const Seat seat : kSeats) {
        expect(duel.account(seat) == DuelAccount{10'000'000, 0, 0, 0, 0, 0} && duel.value(seat) == 10'000'000.0,
               "Both sides should start with $100,000 and no shares.");
    }
    const DuelObservation start = duel.observe(Seat::Ai);
    expect(start.seconds_left == 20 && start.bid_quantities[4] > 0 && start.ask_quantities[4] > 0 &&
               start.mids[9] > 0.0 &&
               std::ranges::count_if(start.bought, [](std::int64_t shares) { return shares > 0; }) >= 8,
           "At the start there should be a book to read, and a past.");

    // One side goes long, and both leave orders behind.
    duel.move(Seat::Ai, DuelMove{DuelMove::Kind::Buy, start.ask_prices[3], 400, 0, 0});
    expect(duel.account(Seat::Ai).position == 400, "Taking through the best offers should fill.");
    duel.run_second();
    const auto left =
        duel.submit(Seat::Player, OrderRequest{0, Side::Sell, OrderType::Limit, 300, start.ask_prices[9] + 50});
    duel.move(Seat::Ai, quotes(start.bid_prices[9] - 50, start.ask_prices[9] + 50, 200));
    expect(left.rested && duel.account(Seat::Ai).bid_quantity == 200, "Orders far from the market should rest.");
    while (duel.open()) {
        duel.step();
    }

    expect(duel.time_left() == 0 && !duel.finished(), "The bell should ring when the time is up.");
    expect(!book_of(duel).has_order(left.order_id) && duel.account(Seat::Ai).bid_quantity == 0,
           "At the bell, both sides' orders should be cancelled.");
    expect(!duel.submit(Seat::Player, OrderRequest{0, Side::Buy, OrderType::Market, 100, 0}).accepted &&
               !duel.move(Seat::Ai, quotes(9'000, 11'000, 100)),
           "After the bell, neither side should trade.");

    duel.run_second();
    const auto close = static_cast<double>(duel.market().previous_close(0).value_or(0));
    expect(duel.finished() && close > 0.0 && duel.market().stats().auctions == 2U && duel.mark() == close,
           "The closing auction should set the price that counts.");
    const DuelAccount ai = duel.account(Seat::Ai);
    expect(ai.position == 400 && duel.value(Seat::Ai) == static_cast<double>(ai.cash) + 400.0 * close &&
               duel.value(Seat::Player) == 10'000'000.0,
           "Both sides should be valued at the closing price.");
    const auto hash = tradematch::state_hash(duel.market().engine());
    duel.step();
    expect(tradematch::state_hash(duel.market().engine()) == hash, "A finished duel should stand still.");
}

void test_history_keeps_the_last_seconds() {
    const auto trade = [](Side aggressor, Quantity quantity, bool auction = false) {
        tradematch::Trade made;
        made.quantity = quantity;
        made.aggressor_side = aggressor;
        made.auction = auction;
        return made;
    };
    tradematch::MarketHistory history;
    const std::array opening{trade(Side::Buy, 9'000, true)};
    history.add_trades(opening);
    history.end_second({9'999, 100, 10'002, 100});
    const std::array busy{trade(Side::Buy, 300), trade(Side::Sell, 200), trade(Side::Buy, 100)};
    history.add_trades(busy);
    history.end_second({10'004, 100, 10'005, 100});
    history.end_second({10'006, 100, std::nullopt, 0});

    DuelObservation seen;
    history.write_to(seen);
    expect(
        seen.mids[0] == 10'004.5 && seen.mids[1] == 10'004.5 && seen.mids[2] == 10'000.5 && seen.mids[29] == 10'000.5,
        "Middle prices run newest first, stay put when a side is empty, and repeat the first before the market "
        "opened.");
    expect(seen.bought[0] == 0 && seen.bought[1] == 400 && seen.sold[1] == 200 && seen.bought[2] == 0,
           "Each second counts what its aggressive orders took, and an auction has none.");
    for (int second = 0; second < 40; ++second) {
        const std::array sale{trade(Side::Sell, static_cast<Quantity>(second + 1))};
        history.add_trades(sale);
        history.end_second({100 + second, 1, 100 + second, 1});
    }
    history.write_to(seen);
    expect(seen.mids[0] == 139.0 && seen.sold[0] == 40 && seen.mids[29] == 110.0 && seen.sold[29] == 11,
           "Only the last seconds are kept.");
}

void test_a_seat_moves_once_a_second() {
    Duel duel(game(6, 10));
    const DuelObservation seen = duel.observe(Seat::Ai);
    expect(duel.move(Seat::Ai, quotes(seen.bid_prices[2], seen.ask_prices[2], 100)), "The first move should count.");
    for (int step = 0; step < 99; ++step) {
        expect(!duel.move(Seat::Ai, DuelMove{DuelMove::Kind::Buy, 20'000, 500, 0, 0}),
               "A second one should be refused.");
        duel.step();
    }
    expect(std::abs(duel.account(Seat::Ai).position) <= 100,
           "Only the quotes of 100 shares should have traded, not a refused move for 500.");
    expect(duel.move(Seat::Player, DuelMove{}), "Each side has moves of its own.");
    duel.step();
    expect(duel.move(Seat::Ai, DuelMove{}), "A second later, the next move should count.");
}

void test_a_move_arrives_after_the_reaction_time() {
    Duel duel(game(9, 3));
    const Price any_price = duel.observe(Seat::Ai).ask_prices[9] + 50;
    const DuelMove buy{DuelMove::Kind::Buy, any_price, 200, 0, 0};
    const auto arrives_after = [&duel](std::int64_t shares) {
        int steps = 0;
        for (; duel.open() && duel.account(Seat::Ai).position != shares; ++steps) {
            duel.step();
        }
        return steps;
    };
    duel.move(Seat::Ai, buy);
    expect(arrives_after(200) == 50, "A move should reach the market half a second after it was made.");

    // A person's own hand is slow enough, so their orders count at once.
    const auto by_hand = duel.submit(Seat::Player, OrderRequest{0, Side::Buy, OrderType::Market, 100, 0});
    expect(by_hand.filled_quantity == 100 && duel.account(Seat::Player).position == 100, "An order should trade now.");

    // What hasn't arrived by the bell never does, even once the closing price is known.
    while (duel.time_left() > kSecond / 4) {
        duel.step();
    }
    expect(duel.move(Seat::Ai, buy) && arrives_after(400) == 25, "The bell should come before the move does.");
    duel.run_second();
    expect(duel.finished() && duel.account(Seat::Ai).position == 200, "A move that came too late should be lost.");

    // It may take up to a second, in which case each one arrives as the next is made.
    DuelConfig slow = game(9, 3);
    slow.reaction = kSecond;
    Duel late(slow);
    for (int second = 0; second < 2; ++second) {
        expect(late.account(Seat::Ai).position == std::int64_t{200} * second && late.move(Seat::Ai, buy),
               "It should be a move late.");
        late.run_second();
    }
    for (const tradematch::Timestamp reaction : {-slow.market.step, kSecond + slow.market.step, slow.market.step / 2}) {
        slow.reaction = reaction;
        expect(throws<std::invalid_argument>([&slow] { const Duel none(slow); }), "No move takes this long.");
    }
}

void test_quotes_rest_where_they_are_asked_to() {
    Duel duel(at_once(game(8, 60)));
    DuelObservation seen = duel.observe(Seat::Ai);
    const Price bid = seen.bid_prices[0] - 60;
    const Price ask = seen.ask_prices[0] + 60;
    const auto next_move = [&duel](const DuelMove& move) {
        duel.run_second();
        expect(duel.move(Seat::Ai, move), "A move a second should count.");
        return duel.account(Seat::Ai);
    };
    expect(next_move(quotes(bid, ask, 300)) == DuelAccount{10'000'000, 0, bid, 300, ask, 300},
           "Both quotes should rest.");
    const auto first = orders_of(duel, Seat::Ai, Side::Buy, bid);
    expect(first.size() == 1U, "A seat should have one bid.");

    // The same quote keeps its place in the queue, and a smaller one shrinks there; a larger one doesn't grow.
    for (const auto& [asked, left] : {std::pair{300, 300U}, std::pair{200, 200U}, std::pair{500, 200U}}) {
        next_move(quotes(bid, ask, asked));
        const auto now = orders_of(duel, Seat::Ai, Side::Buy, bid);
        expect(now.size() == 1U && now[0].order_id == first[0].order_id && now[0].sequence == first[0].sequence &&
                   now[0].remaining_quantity == left,
               "A quote at its old price should stay where it is.");
    }

    // Quotes that would take are brought back to rest beside the other side's best, and don't trade.
    seen = duel.observe(Seat::Ai);
    DuelAccount account = next_move(quotes(ask, ask + 1, 100));
    seen = duel.observe(Seat::Ai);
    expect(account.position == 0 && account.bid_price == seen.ask_prices[0] - 1 && account.ask_price == ask + 1,
           "A bid at the offers should rest a tick below them.");
    account = next_move(quotes(bid - 5, bid - 5, 100));
    seen = duel.observe(Seat::Ai);
    expect(account.bid_price == bid - 5 && account.ask_price == seen.bid_prices[0] + 1,
           "An offer at the bids should rest a tick above them.");

    // A quantity of 0 wants no quote, and the limit cuts what a quote asks for.
    account = next_move(DuelMove{DuelMove::Kind::Quote, bid - 5, 100, 0, 0});
    expect(account.bid_quantity == 100 && account.ask_quantity == 0, "Only the bid should be left.");
    account = next_move(quotes(bid - 9, ask + 9, 5'000));
    expect(account.bid_quantity == 1'000 - account.position && account.ask_quantity == 1'000 + account.position,
           "Quotes should be cut to what the limit allows.");
    expect(next_move(DuelMove{DuelMove::Kind::Quote, 0, 0, 0, 0}).bid_quantity == 0, "Both quotes should be gone.");
}

void test_seats_reach_only_their_own_orders() {
    Duel duel(at_once(game(9, 10)));
    const DuelObservation seen = duel.observe(Seat::Ai);
    const Price price = seen.bid_prices[9] - 40;
    duel.move(Seat::Ai, DuelMove{DuelMove::Kind::Quote, price, 100, 0, 0});
    const OrderId ai_order = orders_of(duel, Seat::Ai, Side::Buy, price).at(0).order_id;
    const OrderId agent_order = book_of(duel).snapshot().asks.front().order_ids.front();
    for (const OrderId order : {ai_order, agent_order}) {
        expect(!duel.cancel(Seat::Player, order).cancelled &&
                   !duel.replace(Seat::Player, OrderRequest{order, Side::Buy, OrderType::Limit, 100, price - 1})
                        .replaced &&
                   book_of(duel).has_order(order),
               "A side shouldn't reach anyone else's orders.");
    }
    expect(duel.cancel(Seat::Ai, ai_order).cancelled && duel.account(Seat::Ai).bid_quantity == 0,
           "A side should be able to cancel its own.");
}

void test_open_orders_count_toward_the_limit() {
    Duel duel(game(10, 10));
    const Price price = duel.observe(Seat::Player).bid_prices[9] - 50;
    const auto bid = [price](std::int64_t quantity, OrderId order_id = 0) {
        return OrderRequest{order_id, Side::Buy, OrderType::Limit, static_cast<Quantity>(quantity), price};
    };
    const auto first = duel.submit(Seat::Player, bid(600));
    expect(first.rested && !duel.submit(Seat::Player, bid(500)).accepted,
           "Two bids that could fill past it shouldn't fit.");
    OrderRequest stop{0, Side::Buy, OrderType::Stop, 400, 0};
    stop.stop_price = price + 500;
    expect(duel.submit(Seat::Player, stop).pending_trigger && !duel.submit(Seat::Player, bid(100)).accepted,
           "A stop that is waiting should count too.");
    expect(!duel.replace(Seat::Player, bid(700, first.order_id)).replaced &&
               duel.replace(Seat::Player, bid(500, first.order_id)).replaced &&
               duel.submit(Seat::Player, bid(100)).rested,
           "An order should be replaced within the limit, and never past it.");
    const auto offer = OrderRequest{0, Side::Sell, OrderType::Limit, 1'000, price + 400};
    expect(duel.submit(Seat::Player, offer).rested && duel.submit(Seat::Ai, bid(1'000)).rested,
           "Each side of the market, and each seat, should have room of its own.");
}

void test_prices_stay_near_the_last_trade() {
    Duel duel(at_once(game(11, 10)));
    const Price last = duel.market().feed().last_price(duel.market().symbol(0)).value_or(0);
    const Price low = last - (last / 20);
    const Price high = last + (last / 20);
    const auto bid = [](Price price, OrderId order_id = 0) {
        return OrderRequest{order_id, Side::Buy, OrderType::Limit, 100, price};
    };
    const auto offer = [](Price price) {
        return OrderRequest{0, Side::Sell, OrderType::Limit, 100, price};
    };
    const auto lowest = duel.submit(Seat::Player, bid(low));
    expect(lowest.rested && duel.submit(Seat::Player, offer(high)).rested, "An order may be 5% from the last trade.");
    expect(!duel.submit(Seat::Player, bid(low - 1)).accepted && !duel.submit(Seat::Player, offer(high + 1)).accepted &&
               !duel.submit(Seat::Player, bid(1)).accepted &&
               !duel.replace(Seat::Player, bid(1, lowest.order_id)).replaced,
           "An order any further away should be refused, or when the book runs out somebody could buy for a cent.");
    duel.move(Seat::Ai, quotes(1, 1'000'000, 100));
    const DuelAccount ai = duel.account(Seat::Ai);
    expect(ai.bid_price == low && ai.ask_price == high, "A move's quotes should be brought that near.");
}

void test_nothing_takes_a_seat_past_its_limit() {
    std::int64_t furthest = 0;
    int refused = 0;
    for (std::uint64_t seed = 1; seed <= 4; ++seed) {
        Duel duel(game(seed, 60));
        RandomPlay play(seed);
        while (duel.open()) {
            if (duel.time_left() % kSecond == 0) {
                play.move(duel, Seat::Player);
                play.move(duel, Seat::Ai);
            } else if (duel.time_left() % (kSecond / 5) == 0) {
                play.send(duel, Seat::Player);
                play.send(duel, Seat::Ai);
            }
            duel.step();
            for (const Seat seat : kSeats) {
                const std::int64_t position = std::abs(duel.account(seat).position);
                expect(position <= 1'000, "A position reached " + std::to_string(position) + " shares.");
                furthest = std::max(furthest, position);
            }
        }
        refused += play.refused();
    }
    expect(furthest == 1'000 && refused > 20, "The play should press against the limit, or it proves nothing.");
}

// What both seats saw at one moment, and how much had been journaled by then.
struct Look {
    std::uint64_t sequence{};
    std::array<DuelObservation, 2> seen;
};

// The fairness check. The journal of a game holds every command the exchange received and nothing else, so an engine
// that replays it has no fair value to leak. What the seats saw must come out of that engine's public feed, and their
// accounts out of its trades, exactly as they were.
void test_observations_come_from_public_data_alone() {
    const TempFile file;
    std::vector<Look> looks;
    std::array<DuelAccount, 2> final_accounts;
    tradematch::OwnerId first_owner = 0;
    {
        tradematch::JournalWriter journal(file.path());
        Duel duel(game(12, 90), &journal);
        RandomPlay play(12);
        first_owner = owner_of(duel, Seat::Player);
        while (duel.open()) {
            if (duel.time_left() % kSecond == 0) {
                looks.push_back(Look{journal.last_sequence(), {duel.observe(Seat::Player), duel.observe(Seat::Ai)}});
                play.move(duel, Seat::Player);
                play.move(duel, Seat::Ai);
            } else if (duel.time_left() % (kSecond / 4) == 0) {
                play.send(duel, Seat::Player);
            }
            duel.step();
        }
        final_accounts = {duel.account(Seat::Player), duel.account(Seat::Ai)};
        journal.close();
    }
    expect(looks.size() == 90U && final_accounts[0].cash != 10'000'000 && final_accounts[1].cash != 10'000'000,
           "Both sides should have traded for 90 seconds.");

    tradematch::MatchingEngine engine;
    tradematch::MarketDataFeed feed;
    engine.set_listener(&feed);
    tradematch::MarketHistory history;
    std::array<DuelAccount, 2> accounts;
    std::array<std::array<OrderId, 2>, 2> last_quotes{};  // the newest post-only orders, which only moves send
    std::map<OrderId, std::size_t> seats;                 // whose each outside order is
    for (DuelAccount& account : accounts) {
        account.cash = 10'000'000;
    }
    const auto account_of = [&](std::size_t seat) {
        DuelAccount account = accounts.at(seat);
        if (const auto bid = engine.book(0).get_order(last_quotes.at(seat)[0])) {
            account.bid_price = bid->price;
            account.bid_quantity = bid->remaining_quantity;
        }
        if (const auto ask = engine.book(0).get_order(last_quotes.at(seat)[1])) {
            account.ask_price = ask->price;
            account.ask_quantity = ask->remaining_quantity;
        }
        return account;
    };

    std::size_t compared = 0;
    int auctions = 0;
    tradematch::Timestamp second = 4 * kSecond;  // the next one to end
    tradematch::JournalReader reader(file.path());
    tradematch::Command command;
    while (reader.next(command)) {
        // Before the game nobody but the agents trades, so a second ends with the last thing they did in it. From then
        // on, the seats act right after it does.
        while (auctions == 2 && second < 14 * kSecond && command.timestamp > second) {
            history.end_second(feed.top_of_book(0));
            second += kSecond;
        }
        if (command.type == tradematch::CommandType::Submit && command.order.owner >= first_owner) {
            const std::size_t seat = command.order.owner - first_owner;
            seats[command.order.order_id] = seat;
            if (command.order.post_only) {
                last_quotes.at(seat).at(static_cast<std::size_t>(command.order.side)) = command.order.order_id;
            }
        }
        if (command.type == tradematch::CommandType::BeginAuction || command.type == tradematch::CommandType::Uncross) {
            ++auctions;
        }
        feed.set_time(command.timestamp);
        const auto trades = tradematch::apply(engine, command);
        history.add_trades(trades);
        for (const tradematch::Trade& trade : trades) {
            if (const auto buyer = seats.find(trade.buy_order_id); buyer != seats.end()) {
                accounts.at(buyer->second).position += trade.quantity;
                accounts.at(buyer->second).cash -= trade.price * trade.quantity;
            }
            if (const auto seller = seats.find(trade.sell_order_id); seller != seats.end()) {
                accounts.at(seller->second).position -= trade.quantity;
                accounts.at(seller->second).cash += trade.price * trade.quantity;
            }
        }
        if (compared < looks.size() && reader.sequence() == looks[compared].sequence) {
            history.end_second(feed.top_of_book(0));
            for (std::size_t seat = 0; seat < 2; ++seat) {
                const DuelObservation rebuilt = tradematch::make_observation(feed.depth(0),
                                                                             history,
                                                                             account_of(seat),
                                                                             90 - static_cast<std::int64_t>(compared));
                expect(rebuilt == looks[compared].seen.at(seat),
                       "Second " + std::to_string(compared) + " should look the same from public data alone.");
            }
            ++compared;
        }
    }
    expect(compared == looks.size(), "Every observation should be compared.");
    for (std::size_t seat = 0; seat < 2; ++seat) {
        expect(accounts.at(seat).cash == final_accounts.at(seat).cash &&
                   accounts.at(seat).position == final_accounts.at(seat).position,
               "Each side's cash and shares should be what its trades add up to.");
    }
}

void test_a_game_replays_on_every_platform() {
    const auto play = [] {
        Duel duel(game(42, 60));
        RandomPlay random(42);
        while (duel.open()) {
            if (duel.time_left() % kSecond == 0) {
                random.move(duel, Seat::Player);
                random.move(duel, Seat::Ai);
            }
            duel.step();
        }
        duel.run_second();
        return std::array{static_cast<std::uint64_t>(duel.value(Seat::Player)),
                          static_cast<std::uint64_t>(duel.value(Seat::Ai)),
                          tradematch::state_hash(duel.market().engine())};
    };
    const auto result = play();
    expect(result == play(), "The same moves should play the same game.");
    // The score check replays a visitor's game on another machine, so every platform in CI must reproduce this one.
    expect(result == std::array<std::uint64_t, 3>{10'009'700U, 9'973'200U, 0x157005753A48ACBCU},
           "The game should end as it does everywhere, but ended with " + std::to_string(result[0]) + ", " +
               std::to_string(result[1]) + ", and the state " + std::to_string(result[2]) + ".");
}

// A simple way to play from an observation: quote beside the best prices, and trade out of large positions.
DuelMove simple_move(const DuelObservation& seen) {
    if (std::abs(seen.account.position) > 600) {
        return DuelMove{seen.account.position > 0 ? DuelMove::Kind::Sell : DuelMove::Kind::Buy,
                        seen.ask_prices[1],
                        300,
                        seen.bid_prices[1],
                        300};
    }
    return quotes(seen.bid_prices[0], seen.ask_prices[0], 200);
}

void test_a_batch_plays_its_games_as_they_play_alone() {
    constexpr std::size_t kGames = 12;
    std::vector<std::uint64_t> seeds(kGames);
    std::iota(seeds.begin(), seeds.end(), std::uint64_t{100});
    std::vector<std::vector<DuelBatch::Observations>> seen_alone;
    std::vector<DuelBatch::Values> values;
    std::vector<std::uint64_t> hashes;
    for (const std::uint64_t seed : seeds) {
        Duel duel(game(seed, 30));
        auto& seen = seen_alone.emplace_back();
        for (;;) {
            seen.push_back({duel.observe(Seat::Player), duel.observe(Seat::Ai)});
            if (duel.finished()) {
                break;
            }
            duel.move(Seat::Player, simple_move(seen.back()[0]));
            duel.move(Seat::Ai, simple_move(seen.back()[1]));
            duel.run_second();
        }
        values.push_back({duel.value(Seat::Player), duel.value(Seat::Ai)});
        hashes.push_back(tradematch::state_hash(duel.market().engine()));
    }

    for (const std::size_t threads : {1U, 3U, 8U}) {
        DuelBatch batch(kGames, game(0, 30), threads);
        expect(batch.threads() == threads && batch.finished(), "A batch should wait for its first reset.");
        for (int round = 0; round < 2; ++round) {  // a second round, on the same batch, plays the same games again
            batch.reset(seeds);
            std::size_t second = 0;
            for (;; ++second) {
                for (std::size_t index = 0; index < kGames; ++index) {
                    expect(batch.observations()[index] == seen_alone[index].at(second),
                           "A game should look the same in a batch as alone.");
                    batch.moves()[index] = {simple_move(batch.observations()[index][0]),
                                            simple_move(batch.observations()[index][1])};
                }
                if (batch.finished()) {
                    break;
                }
                batch.step();
            }
            expect(second == 30U, "A batch should take a step a second.");
            for (std::size_t index = 0; index < kGames; ++index) {
                expect(batch.values()[index] == values[index] &&
                           tradematch::state_hash(batch.game(index).market().engine()) == hashes[index],
                       "A game should end the same in a batch as alone.");
            }
        }
    }
}

void test_a_batch_refuses_what_it_cannot_play() {
    DuelBatch batch(3, game(0, 5), 2);
    const std::vector<std::uint64_t> two{1, 2};
    const std::vector<std::uint64_t> three{1, 2, 3};
    expect(throws<std::logic_error>([&] { batch.step(); }), "A batch shouldn't step before it is reset.");
    expect(throws<std::invalid_argument>([&] { batch.reset(two); }), "Every game needs a seed.");
    batch.reset(three);
    while (!batch.finished()) {
        batch.step();
    }
    expect(throws<std::logic_error>([&] { batch.step(); }), "A finished batch shouldn't step.");
    expect(throws<std::invalid_argument>([] { const DuelBatch none(0, game(0)); }), "A batch needs a game.");

    DuelConfig odd = game(0);
    odd.warmup = kSecond / 2;
    DuelBatch broken(3, odd, 2);
    expect(throws<std::invalid_argument>([&] { broken.reset(three); }),
           "What goes wrong on a thread of the pool should reach the caller.");
}

void test_the_ai_reads_what_is_on_the_book() {
    DuelObservation seen;
    seen.seconds_left = 90;
    seen.bid_prices = {9'999, 9'995};
    seen.bid_quantities = {1'000, 3'000};
    seen.ask_prices = {10'002, 10'006};
    seen.ask_quantities = {250, 750};
    seen.mids.fill(10'000.5);
    seen.mids[1] = 9'990.5;  // it has risen ten ticks in the last second
    seen.account = {0, -500, 9'996, 300, 0, 0};
    const auto near = [](float value, double expected) {
        return std::abs(static_cast<double>(value) - expected) < 1e-6;
    };

    const auto buying = tradematch::duel_inputs(seen, Side::Buy);
    expect(near(buying[0], 0.5) && near(buying[1], 0.75) && buying[2] == 0.0F, "First come its own side's sizes.");
    expect(near(buying[10], 1.5 / 6.5) && near(buying[11], 5.5 / 10.5) && buying[12] == 1.0F,
           "Then how far its levels are, where one that isn't there is as far as can be.");
    expect(near(buying[20], 0.2) && near(buying[30], 1.5 / 6.5), "Then the other side's.");
    expect(near(buying[40], 0.6) && near(buying[41], 0.6) && near(buying[43], 0.6),
           "The book leans the same way at every depth.");
    expect(near(buying[44], 0.5) && buying[45] == 0.0F, "A rise is good for a buyer.");
    expect(near(buying[51], 0.3) && near(buying[52], 4.5 / 9.5) && buying[53] == 0.0F && buying[54] == 1.0F,
           "Then its quotes: it has a bid, and no ask.");
    expect(near(buying[55], -0.5) && near(buying[56], 0.5) && near(buying[57], 0.5) && near(buying[58], 0.6),
           "Last come the position, its size, the time left, and the spread.");
    const auto selling = tradematch::duel_inputs(seen, Side::Sell);
    expect(selling[0] == buying[20] && selling[20] == buying[0] && selling[40] == -buying[40] &&
               selling[44] == -buying[44] && selling[53] == buying[51] && selling[55] == -buying[55] &&
               selling[58] == buying[58],
           "A seller sees the same market the other way round.");
}

// The same market with buyers and sellers trading places: every price as far on the other side of the middle.
DuelObservation mirrored(const DuelObservation& seen) {
    DuelObservation mirror = seen;
    const auto twice_the_middle = static_cast<std::int64_t>(2.0 * seen.mids.front());
    std::swap(mirror.bid_prices, mirror.ask_prices);
    std::swap(mirror.bid_quantities, mirror.ask_quantities);
    for (std::size_t level = 0; level < DuelObservation::kLevels; ++level) {
        mirror.bid_prices.at(level) = twice_the_middle - mirror.bid_prices.at(level);
        mirror.ask_prices.at(level) = twice_the_middle - mirror.ask_prices.at(level);
    }
    for (double& middle : mirror.mids) {
        middle = static_cast<double>(twice_the_middle) - middle;
    }
    const DuelAccount& account = seen.account;
    mirror.account = {account.cash,
                      -account.position,
                      twice_the_middle - account.ask_price,
                      account.ask_quantity,
                      twice_the_middle - account.bid_price,
                      account.bid_quantity};
    return mirror;
}

void test_the_ai_cannot_favor_a_side() {
    Duel duel(game(14, 60));
    RandomPlay play(14);
    int held = 0;
    int quoted = 0;
    while (duel.open()) {
        for (const Seat seat : kSeats) {
            const DuelObservation seen = duel.observe(seat);
            expect(tradematch::duel_inputs(mirrored(seen), Side::Buy) == tradematch::duel_inputs(seen, Side::Sell),
                   "A seller's view should be exactly a buyer's view of the market's mirror image.");
            held += seen.account.position != 0 ? 1 : 0;
            quoted += seen.account.bid_quantity != seen.account.ask_quantity ? 1 : 0;
            play.move(duel, seat);
        }
        duel.run_second();
    }
    expect(held > 60 && quoted > 20, "The seats should have held something, and quoted, much of the time.");
}

void test_the_ai_choices_are_moves() {
    DuelObservation seen;
    seen.bid_prices.front() = 9'999;
    seen.ask_prices.front() = 10'001;
    expect(tradematch::duel_move(0, seen).kind == DuelMove::Kind::Hold, "The first choice should wait.");
    for (std::size_t size = 0; size < tradematch::kDuelSizes.size(); ++size) {
        const DuelMove buy = tradematch::duel_move(1 + size, seen);
        const DuelMove sell = tradematch::duel_move(1 + tradematch::kDuelSizes.size() + size, seen);
        expect(buy.kind == DuelMove::Kind::Buy && buy.bid_quantity == tradematch::kDuelSizes.at(size) &&
                   buy.bid_price == 10'006,
               "Then each size should buy, up to five ticks past the best offer.");
        expect(sell.kind == DuelMove::Kind::Sell && sell.ask_quantity == tradematch::kDuelSizes.at(size) &&
                   sell.ask_price == 9'994,
               "Then each size should sell, down to five ticks past the best bid.");
    }
    const auto quote = [&seen](std::size_t bid, std::size_t ask) {
        return tradematch::duel_move(1 + (2 * tradematch::kDuelSizes.size()) + (5 * bid) + ask, seen);
    };
    const DuelMove none = quote(0, 0);
    expect(none.kind == DuelMove::Kind::Quote && none.bid_quantity == 0 && none.ask_quantity == 0,
           "Then comes having no quotes at all.");
    const DuelMove both = quote(1, 4);
    expect(both.bid_price == 10'000 && both.ask_price == 10'006 && both.bid_quantity == 1'000 &&
               both.ask_quantity == 1'000,
           "Then every bid with every ask: here one a tick inside the market, and one five ticks behind it.");
    const DuelMove one = quote(2, 0);
    expect(one.bid_price == 9'999 && one.bid_quantity == 1'000 && one.ask_quantity == 0,
           "Or one of them alone, here at the best price.");
    seen.bid_prices.front() = 0;
    expect(quote(4, 4).bid_quantity == 0 && quote(4, 4).ask_quantity == 1'000,
           "With no bids left there is no best one to quote behind, and a bid for next to nothing isn't one to make.");
    expect(tradematch::kDuelChoices == 34 && quote(4, 4).ask_price == 10'006 &&
               throws<std::out_of_range>([&seen] { tradematch::duel_move(tradematch::kDuelChoices, seen); }),
           "There should be no more choices.");
}

void test_the_network_adds_up() {
    // Weights that are all 0 but for a few, so that the scores can be worked out by hand: the first hidden unit is the
    // position plus a half, the next layer passes it on, and the outputs are waiting, buying 200, and quoting no bid or
    // ask, at 1, 2, and 3 times that.
    constexpr std::size_t kHidden = tradematch::DuelPolicy::kHidden;
    constexpr std::size_t kOutputs = tradematch::DuelPolicy::kOutputs;
    constexpr std::size_t kPosition = 55;
    constexpr std::int16_t kOne = 4'096;
    std::vector<std::int16_t> weights(tradematch::DuelPolicy::kWeights);
    weights[kPosition * kHidden] = kOne;
    weights[tradematch::kDuelInputs * kHidden] = kOne / 2;
    const std::size_t second = (tradematch::kDuelInputs + 1) * kHidden;
    weights[second] = kOne;
    const std::size_t last = second + ((kHidden + 1) * kHidden);
    weights[last] = kOne;
    weights[last + 1] = 2 * kOne;
    weights[last + 5] = 3 * kOne;
    const tradematch::DuelPolicy policy(weights);

    DuelObservation seen;
    seen.mids.fill(10'000.0);
    seen.account.position = 250;  // a buyer's view has 0.25 + 0.5 = 0.75 in the first unit, and a seller's 0.25
    const auto scores = policy.scores(seen);
    expect(scores[0] == 0.75F + 0.25F, "Waiting should be worth what both sides think of it.");
    expect(scores[1] == 1.5F && scores[2] == 0.0F && scores[5] == 0.5F,
           "Buying should be worth what the buyer's view says, and selling what the seller's does.");
    expect(scores[9] == 2.25F + 0.75F && scores[10] == 2.25F && scores[14] == 0.75F && scores[15] == 0.0F,
           "A pair of quotes should be worth its bid and its ask together.");
    expect(policy.choose(seen) == 9U, "It should choose the best score.");
    seen.account.position = 1'000;  // now a seller's view has a half less than nothing, which counts as nothing
    expect(policy.scores(seen)[0] == 1.5F, "A hidden unit should never be negative.");
    expect(kOutputs == 10U && throws<std::invalid_argument>([&weights] {
               weights.pop_back();
               const tradematch::DuelPolicy short_of_one(weights);
           }),
           "Every weight should be needed.");
}

// Every choice a level makes in a whole game, and what it ends the game with, as one number (FNV-1a).
std::uint64_t fingerprint_of(tradematch::DuelLevel level, std::uint64_t seed) {
    Duel duel(game(seed));
    std::uint64_t fingerprint = 0xCBF29CE484222325ULL;
    const auto add = [&fingerprint](std::uint64_t value) {
        fingerprint = (fingerprint ^ value) * 0x100000001B3ULL;
    };
    while (duel.open()) {
        const DuelObservation seen = duel.observe(Seat::Ai);
        const std::size_t choice = tradematch::duel_ai(level).choose(seen);
        add(choice);
        duel.move(Seat::Ai, tradematch::duel_move(choice, seen));
        duel.run_second();
    }
    duel.run_second();
    add(static_cast<std::uint64_t>(duel.value(Seat::Ai)));
    return fingerprint;
}

void test_the_ai_plays_the_same_everywhere() {
    // The score check replays a visitor's game with the AI in it, so every platform must see it make the same choices.
    using enum tradematch::DuelLevel;
    const std::array<std::uint64_t, 3> played{fingerprint_of(Easy, 77),
                                              fingerprint_of(Medium, 77),
                                              fingerprint_of(Hard, 77)};
    expect(played == std::array<std::uint64_t, 3>{0xC88E4B959FD47495U, 0x8C8F314901E40CBBU, 0x6A530E8441086E87U},
           "The AI should play as it does everywhere, but its games have the fingerprints " +
               std::to_string(played[0]) + ", " + std::to_string(played[1]) + ", and " + std::to_string(played[2]) +
               ".");
}

// The AI must be as good on the page as the final test found it, so it must play there exactly as it did in a batch.
void test_the_ai_plays_a_person_as_it_was_tested() {
    using enum tradematch::DuelLevel;
    const std::vector<std::uint64_t> seeds{901, 902};
    for (const auto level : {Easy, Medium, Hard}) {
        DuelBatch batch(seeds.size(), DuelConfig{}, 2);
        batch.reset(seeds);
        while (!batch.finished()) {
            for (std::size_t index = 0; index < seeds.size(); ++index) {
                const DuelObservation& seen = batch.observations()[index][1];
                batch.moves()[index][1] = tradematch::duel_move(tradematch::duel_ai(level).choose(seen), seen);
            }
            batch.step();
        }
        for (std::size_t index = 0; index < seeds.size(); ++index) {
            DuelGame alone(seeds[index], level);
            while (!alone.duel().finished()) {
                alone.step();
            }
            expect(alone.duel().value(Seat::Ai) == batch.values()[index][1] && batch.values()[index][1] != 1e7 &&
                       tradematch::state_hash(alone.duel().market().engine()) ==
                           tradematch::state_hash(batch.game(index).market().engine()),
                   "Against someone who does nothing, the AI should play the same game as in a batch.");
        }
    }
}

// Someone playing by hand: a few times a second they trade at once, rest an order, move one, or cancel one.
void play_by_hand(DuelGame& duel, std::uint64_t seed) {
    std::mt19937_64 rng(seed);
    const auto below = [&rng](std::uint64_t count) {
        return static_cast<std::int64_t>(rng() % count);
    };
    while (duel.duel().open()) {
        if (below(25) == 0) {
            const Side side = below(2) == 0 ? Side::Buy : Side::Sell;
            const auto around = static_cast<Price>(duel.duel().mark());
            const auto open = duel.open_orders();
            const std::int64_t roll = below(10);
            if (roll < 3) {
                duel.send(side, 100 * (1 + below(6)));
            } else if (roll < 7 || open.empty()) {
                duel.send(side, 100 * (1 + below(6)), around + below(9) - 4);
            } else if (roll < 9) {
                duel.move(open.at(static_cast<std::size_t>(below(open.size()))).id, around + below(9) - 4);
            } else {
                duel.cancel(open.at(static_cast<std::size_t>(below(open.size()))).id);
            }
        }
        duel.step();
    }
    while (!duel.duel().finished()) {
        duel.step();
    }
}

void test_a_game_replays_from_what_the_person_did() {
    using Kind = DuelGame::Action::Kind;
    DuelGame played(31, tradematch::DuelLevel::Medium);
    play_by_hand(played, 31);
    const auto& actions = played.actions();
    for (const Kind kind : {Kind::Buy, Kind::Sell, Kind::Cancel, Kind::Move}) {
        expect(std::ranges::count(actions, kind, &DuelGame::Action::kind) > 5,
               "The play should do all there is to do.");
    }

    DuelGame again(31, tradematch::DuelLevel::Medium);
    again.replay(actions);
    expect(again.duel().value(Seat::Player) == played.duel().value(Seat::Player) &&
               again.duel().value(Seat::Ai) == played.duel().value(Seat::Ai) && again.fills() == played.fills() &&
               again.actions() == actions &&
               tradematch::state_hash(again.duel().market().engine()) ==
                   tradematch::state_hash(played.duel().market().engine()),
           "The same actions should give the same game, to the cent.");
    DuelGame other(31, tradematch::DuelLevel::Hard);
    bool differs = false;
    try {
        other.replay(actions);
        differs = other.duel().value(Seat::Ai) != played.duel().value(Seat::Ai);
    } catch (const std::invalid_argument&) {
        differs = true;  // an order it meets there may have filled before it is cancelled
    }
    expect(differs, "Against another level it should be another game.");

    // The fills are all there is to know about where both sides' money went.
    for (const Seat seat : kSeats) {
        std::int64_t cash = 10'000'000;
        std::int64_t position = 0;
        for (const DuelGame::Fill& fill : played.fills()) {
            if (fill.seat == seat) {
                const std::int64_t shares = fill.side == Side::Buy ? fill.quantity : -std::int64_t{fill.quantity};
                position += shares;
                cash -= shares * fill.price;
            }
        }
        const DuelAccount account = played.duel().account(seat);
        expect(cash == account.cash && position == account.position && cash != 10'000'000,
               "A side's fills should add up to its account.");
    }
}

void test_what_cannot_have_been_a_game_is_refused() {
    using Action = DuelGame::Action;
    using Kind = Action::Kind;
    const Action buy{50, Kind::Buy, 100, 0, 0};
    const auto refuses = [](const std::vector<Action>& actions) {
        DuelGame duel(32, tradematch::DuelLevel::Easy);
        return throws<std::invalid_argument>([&] { duel.replay(actions); });
    };
    expect(!refuses({}) && !refuses({buy, buy}), "Doing nothing is a game, and so is doing two things at once.");
    expect(refuses({buy, Action{49, Kind::Buy, 100, 0, 0}}), "Time doesn't go backwards.");
    expect(refuses({Action{-1, Kind::Buy, 100, 0, 0}}), "Nothing is done before the start.");
    expect(refuses({Action{18'000, Kind::Buy, 100, 0, 0}}), "Nor after the bell.");
    expect(refuses({Action{10, Kind::Buy, 1'001, 0, 0}}), "The position limit holds in a replay too.");
    expect(refuses({Action{10, Kind::Buy, 100, 1, 0}}), "So does the limit on prices.");
    expect(refuses({Action{10, Kind::Buy, 0, 0, 0}}) && refuses({Action{10, Kind::Sell, 100, -5, 0}}) &&
               refuses({Action{10, Kind::Buy, 5'000'000'000, 0, 0}}),
           "An order has a size and a price that make sense.");
    expect(refuses({buy, Action{60, Kind::Cancel, 0, 0, 0}}) && refuses({Action{60, Kind::Move, 0, 10'000, 3}}),
           "Only an order that is there can be cancelled or moved.");

    // A game has an end even for someone who never stops ordering.
    DuelGame busy(32, tradematch::DuelLevel::Easy);
    const auto far = static_cast<Price>(busy.duel().mark()) - 200;
    const auto resting = busy.send(Side::Buy, 1, far).order_id;
    while (busy.actions().size() < DuelGame::kMaxActions) {
        expect(busy.move(resting, far + static_cast<Price>(busy.actions().size() % 2)).replaced, "It should move.");
    }
    expect(
        !busy.send(Side::Buy, 1).accepted && !busy.move(resting, far + 5).replaced && !busy.cancel(resting).cancelled,
        "There is a limit to how much one can do in a game.");
    expect(!refuses(busy.actions()), "A game that reached it should replay.");
}

struct TestCase {
    const char* name;
    std::function<void()> run;
};

int run_all_tests() {
    const std::vector<TestCase> tests = {
        {"both_sides_start_level_and_trade_until_the_bell", test_both_sides_start_level_and_trade_until_the_bell},
        {"history_keeps_the_last_seconds", test_history_keeps_the_last_seconds},
        {"a_seat_moves_once_a_second", test_a_seat_moves_once_a_second},
        {"a_move_arrives_after_the_reaction_time", test_a_move_arrives_after_the_reaction_time},
        {"quotes_rest_where_they_are_asked_to", test_quotes_rest_where_they_are_asked_to},
        {"seats_reach_only_their_own_orders", test_seats_reach_only_their_own_orders},
        {"open_orders_count_toward_the_limit", test_open_orders_count_toward_the_limit},
        {"prices_stay_near_the_last_trade", test_prices_stay_near_the_last_trade},
        {"nothing_takes_a_seat_past_its_limit", test_nothing_takes_a_seat_past_its_limit},
        {"observations_come_from_public_data_alone", test_observations_come_from_public_data_alone},
        {"a_game_replays_on_every_platform", test_a_game_replays_on_every_platform},
        {"a_batch_plays_its_games_as_they_play_alone", test_a_batch_plays_its_games_as_they_play_alone},
        {"a_batch_refuses_what_it_cannot_play", test_a_batch_refuses_what_it_cannot_play},
        {"the_ai_reads_what_is_on_the_book", test_the_ai_reads_what_is_on_the_book},
        {"the_ai_cannot_favor_a_side", test_the_ai_cannot_favor_a_side},
        {"the_ai_choices_are_moves", test_the_ai_choices_are_moves},
        {"the_network_adds_up", test_the_network_adds_up},
        {"the_ai_plays_the_same_everywhere", test_the_ai_plays_the_same_everywhere},
        {"the_ai_plays_a_person_as_it_was_tested", test_the_ai_plays_a_person_as_it_was_tested},
        {"a_game_replays_from_what_the_person_did", test_a_game_replays_from_what_the_person_did},
        {"what_cannot_have_been_a_game_is_refused", test_what_cannot_have_been_a_game_is_refused},
    };

    std::size_t failures = 0;
    for (const auto& test : tests) {
        try {
            test.run();
            std::cout << "[PASS] " << test.name << '\n';
        } catch (const std::exception& error) {
            ++failures;
            std::cout << "[FAIL] " << test.name << ": " << error.what() << '\n';
        }
    }

    if (failures == 0U) {
        std::cout << "All duel tests passed (" << tests.size() << ").\n";
        return 0;
    }
    std::cout << failures << " test(s) failed.\n";
    return 1;
}

}  // namespace

int main() {
    try {
        return run_all_tests();
    } catch (const std::exception& error) {
        std::cerr << "fatal: " << error.what() << '\n';
        return 1;
    }
}
