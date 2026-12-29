// Runs at most `max` tasks at once; the rest wait in order.
export function createLimiter(max) {
  let active = 0;
  const waiting = [];
  return async function run(task) {
    if (active >= max) await new Promise((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next(); // hands over this slot
      else active--;
    }
  };
}
