// Measures how fast duels can be simulated for training and scoring: whole games, played side by side by both seats, on
// one thread and on more. Every run must end with the same values, whatever its number of threads.
#include "system_info.hpp"
#include "tradematch/duel_batch.hpp"

#include <algorithm>
#include <charconv>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <exception>
#include <iomanip>
#include <iostream>
#include <numeric>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>
#include <vector>

namespace {

using tradematch::DuelBatch;
using tradematch::DuelMove;
using tradematch::DuelObservation;

constexpr std::int64_t kSecond = 1'000'000'000;

struct Options {
    std::size_t games{200};
    std::size_t threads{0};  // 0 measures one thread, then twice as many each time, up to every core
    std::size_t runs{3};
    std::int64_t seconds{180};
};

void print_usage() {
    std::cout << "usage: tradematch_duel_benchmark [--games N] [--threads N] [--runs N] [--seconds N]\n"
                 "\n"
                 "  --threads N   measure only this many threads (default: 1, 2, 4, ... up to every core)\n"
                 "  --runs N      runs per number of threads, of which the fastest counts (default 3)\n"
                 "  --seconds N   the length of a duel (default 180)\n";
}

std::size_t parse_number(const std::string& flag, const std::string& value) {
    std::size_t parsed = 0;
    const auto* const last = value.data() + value.size();
    const auto [stop, error] = std::from_chars(value.data(), last, parsed);
    if (value.empty() || error != std::errc{} || stop != last || parsed == 0) {
        throw std::invalid_argument("expected a positive integer for " + flag);
    }
    return parsed;
}

// Returns nothing when --help was printed.
std::optional<Options> parse_options(int argc, char** argv) {
    Options options;
    const std::vector<std::string> args(argv + 1, argv + argc);
    for (std::size_t index = 0; index < args.size(); ++index) {
        const std::string& arg = args[index];
        if (arg == "--help" || arg == "-h") {
            print_usage();
            return std::nullopt;
        }
        if (index + 1 >= args.size()) {
            throw std::invalid_argument("missing value for " + arg);
        }
        const std::size_t value = parse_number(arg, args[++index]);
        if (arg == "--games") {
            options.games = value;
        } else if (arg == "--threads") {
            options.threads = value;
        } else if (arg == "--runs") {
            options.runs = value;
        } else if (arg == "--seconds") {
            options.seconds = static_cast<std::int64_t>(value);
        } else {
            throw std::invalid_argument("unknown option " + arg);
        }
    }
    return options;
}

// Quotes the best prices, so that both seats keep the exchange as busy as a trader would.
DuelMove quote_the_best_prices(const DuelObservation& seen) {
    return DuelMove{DuelMove::Kind::Quote, seen.bid_prices[0], 200, seen.ask_prices[0], 200};
}

struct Run {
    double seconds{};
    std::vector<DuelBatch::Values> values;
};

Run play(DuelBatch& batch, std::span<const std::uint64_t> seeds) {
    const auto start = std::chrono::steady_clock::now();
    batch.reset(seeds);
    while (!batch.finished()) {
        for (std::size_t game = 0; game < batch.games(); ++game) {
            for (std::size_t seat = 0; seat < tradematch::kSeatCount; ++seat) {
                batch.moves()[game].at(seat) = quote_the_best_prices(batch.observations()[game].at(seat));
            }
        }
        batch.step();
    }
    const std::chrono::duration<double> elapsed = std::chrono::steady_clock::now() - start;
    return Run{elapsed.count(), {batch.values().begin(), batch.values().end()}};
}

int run(int argc, char** argv) {
    const auto parsed = parse_options(argc, argv);
    if (!parsed) {
        return 0;
    }
    const Options& options = *parsed;
    tradematch::DuelConfig config;
    config.duration = options.seconds * kSecond;
    std::vector<std::uint64_t> seeds(options.games);
    std::iota(seeds.begin(), seeds.end(), std::uint64_t{1});

    std::vector<std::size_t> thread_counts{options.threads};
    if (options.threads == 0) {
        const std::size_t cores = std::max<std::size_t>(1, std::thread::hardware_concurrency());
        thread_counts.clear();
        for (std::size_t threads = 1; threads < cores; threads *= 2) {
            thread_counts.push_back(threads);
        }
        thread_counts.push_back(cores);
    }

    std::cout << "TradeMatch duel benchmark\n";
    std::cout << "  host       " << tradematch::bench::cpu_name() << " | " << tradematch::bench::compiler_name()
              << " | " << (tradematch::bench::optimized_build() ? "optimized build" : "UNOPTIMIZED build") << '\n';
    std::cout << "  workload   " << options.games << " duels of " << options.seconds
              << " seconds, both sides quoting the best prices once a second\n\n";
    std::cout << "  threads    duels/s    decisions/s a side    speedup\n";

    std::vector<DuelBatch::Values> expected;
    double single = 0.0;
    bool verified = true;
    for (const std::size_t threads : thread_counts) {
        DuelBatch batch(options.games, config, threads);
        double best = 0.0;
        for (std::size_t attempt = 0; attempt < options.runs; ++attempt) {
            const Run result = play(batch, seeds);
            best = std::max(best, static_cast<double>(options.games) / result.seconds);
            if (expected.empty()) {
                expected = result.values;
            }
            verified = verified && result.values == expected;
        }
        single = single == 0.0 ? best : single;
        std::cout << "  " << std::left << std::setw(7) << batch.threads() << std::right << std::fixed
                  << std::setprecision(1) << std::setw(11) << best << std::setprecision(0) << std::setw(22)
                  << best * static_cast<double>(options.seconds) << std::setprecision(1) << std::setw(10)
                  << best / single << "x\n";
    }
    std::cout << "\n  verified   "
              << (verified ? "every run ended with the same values" : "MISMATCH between runs of the same seeds")
              << '\n';
    return verified ? 0 : 1;
}

}  // namespace

int main(int argc, char** argv) {
    try {
        return run(argc, argv);
    } catch (const std::exception& error) {
        std::cerr << "error: " << error.what() << '\n';
        return 1;
    }
}
