// Formatting for the playground. Prices are integer ticks of one cent; times are simulated nanoseconds.

export const price = (ticks) => (ticks / 100).toFixed(2);

const whole = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export const grouped = (value) => whole.format(Math.round(value));

const dollars = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Money from ticks of one cent, signed: +$1,234.50 or −$12.00.
export function money(cents, signed = true) {
  const sign = cents > 0.5 ? '+' : cents < -0.5 ? '−' : '';
  return `${signed ? sign : cents < -0.5 ? '−' : ''}$${dollars.format(Math.abs(cents) / 100)}`;
}

// 1,234 below ten thousand, then 12.3K, 123K, 1.2M, and so on.
export function compact(value) {
  const magnitude = Math.abs(value);
  if (magnitude >= 1e9) {
    return `${(value / 1e9).toFixed(magnitude >= 1e10 ? 0 : 1)}B`;
  }
  if (magnitude >= 1e6) {
    return `${(value / 1e6).toFixed(magnitude >= 1e7 ? 0 : 1)}M`;
  }
  if (magnitude >= 1e4) {
    return `${(value / 1e3).toFixed(magnitude >= 1e5 ? 0 : 1)}K`;
  }
  return grouped(value);
}

// The time of day in a simulated day of `daySeconds`, as mm:ss with `decimals` decimal places.
export function clock(nanoseconds, daySeconds, decimals = 2) {
  const seconds = (nanoseconds / 1e9) % daySeconds;
  const whole = decimals === 0 ? Math.floor(seconds % 60) : seconds % 60;
  const text = decimals === 0 ? String(whole) : whole.toFixed(decimals);
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${text.padStart(decimals === 0 ? 2 : 3 + decimals, '0')}`;
}
