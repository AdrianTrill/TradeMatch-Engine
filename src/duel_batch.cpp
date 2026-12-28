#include "tradematch/duel_batch.hpp"

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstddef>
#include <exception>
#include <functional>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <utility>

namespace tradematch {

// Runs one task for every index below a count, on its threads and the caller's. Whoever is free takes the next index,
// so that cores of different speeds, and games of different lengths, even out.
class DuelBatch::Pool {
public:
    explicit Pool(std::size_t threads) {
        for (std::size_t index = 1; index < threads; ++index) {
            threads_.emplace_back([this] { work(); });
        }
    }
    Pool(const Pool&) = delete;
    Pool& operator=(const Pool&) = delete;
    Pool(Pool&&) = delete;
    Pool& operator=(Pool&&) = delete;
    ~Pool() {
        {
            const std::scoped_lock lock(mutex_);
            stopping_ = true;
        }
        start_.notify_all();
        for (std::thread& thread : threads_) {
            thread.join();
        }
    }

    // Returns once every index is done, and throws the first exception a task threw.
    void run(std::size_t count, const std::function<void(std::size_t)>& task) {
        {
            const std::scoped_lock lock(mutex_);
            task_ = &task;
            count_ = count;
            next_.store(0, std::memory_order_relaxed);
            working_ = threads_.size();
            ++round_;
        }
        start_.notify_all();
        take_turns(task, count);
        std::unique_lock lock(mutex_);
        done_.wait(lock, [this] { return working_ == 0; });
        if (error_) {
            std::rethrow_exception(std::exchange(error_, nullptr));
        }
    }

    std::size_t threads() const noexcept {
        return threads_.size() + 1;
    }

private:
    void take_turns(const std::function<void(std::size_t)>& task, std::size_t count) {
        for (std::size_t index = next_.fetch_add(1, std::memory_order_relaxed); index < count;
             index = next_.fetch_add(1, std::memory_order_relaxed)) {
            try {
                task(index);
            } catch (...) {
                const std::scoped_lock lock(mutex_);
                if (!error_) {
                    error_ = std::current_exception();
                }
            }
        }
    }

    void work() {
        std::uint64_t round = 0;
        std::unique_lock lock(mutex_);
        for (;;) {
            start_.wait(lock, [&] { return stopping_ || round_ != round; });
            if (stopping_) {
                return;
            }
            round = round_;
            const std::function<void(std::size_t)>& task = *task_;
            const std::size_t count = count_;
            lock.unlock();
            take_turns(task, count);
            lock.lock();
            if (--working_ == 0) {
                done_.notify_one();
            }
        }
    }

    std::mutex mutex_;  // guards everything but next_
    std::condition_variable start_;
    std::condition_variable done_;
    const std::function<void(std::size_t)>* task_{nullptr};
    std::size_t count_{0};
    std::atomic<std::size_t> next_{0};
    std::size_t working_{0};  // pool threads that haven't finished this round
    std::uint64_t round_{0};
    std::exception_ptr error_;
    bool stopping_{false};
    std::vector<std::thread> threads_;
};

DuelBatch::DuelBatch(std::size_t games, DuelConfig config, std::size_t threads)
    : config_(std::move(config)), games_(games), moves_(games), observations_(games), values_(games) {
    if (games == 0) {
        throw std::invalid_argument("a batch needs at least one game");
    }
    if (threads == 0) {
        threads = std::max<std::size_t>(1, std::thread::hardware_concurrency());
    }
    pool_ = std::make_unique<Pool>(std::min(threads, games));
}

DuelBatch::~DuelBatch() = default;

std::size_t DuelBatch::threads() const noexcept {
    return pool_->threads();
}

bool DuelBatch::finished() const noexcept {
    return games_.front() == nullptr || games_.front()->finished();
}

void DuelBatch::reset(std::span<const std::uint64_t> seeds) {
    if (seeds.size() != games_.size()) {
        throw std::invalid_argument("a batch needs one seed for each of its games");
    }
    std::ranges::fill(moves_, Moves{});
    pool_->run(games_.size(), [this, seeds](std::size_t index) {
        DuelConfig config = config_;
        config.market.seed = seeds[index];
        games_[index] = std::make_unique<Duel>(config);
        look(index);
    });
}

void DuelBatch::step() {
    if (finished()) {
        throw std::logic_error("the batch's games are finished: reset it to play more");
    }
    pool_->run(games_.size(), [this](std::size_t index) {
        Duel& game = *games_[index];
        for (std::size_t seat = 0; seat < kSeatCount; ++seat) {
            game.move(static_cast<Seat>(seat), moves_[index][seat]);
        }
        game.run_second();
        look(index);
    });
}

// Writes down what both seats of a game see, and what they are worth.
void DuelBatch::look(std::size_t index) {
    const Duel& game = *games_[index];
    for (std::size_t seat = 0; seat < kSeatCount; ++seat) {
        observations_[index][seat] = game.observe(static_cast<Seat>(seat));
        values_[index][seat] = game.value(static_cast<Seat>(seat));
    }
}

}  // namespace tradematch
