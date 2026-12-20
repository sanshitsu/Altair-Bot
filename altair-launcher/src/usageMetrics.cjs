const pacificDateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function pacificDateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = Object.fromEntries(pacificDateFormatter.formatToParts(date)
    .filter((part) => part.type !== 'literal')
    .map(({ type, value: partValue }) => [type, partValue]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function nextPacificMidnight(value = Date.now()) {
  const start = value instanceof Date ? value.getTime() : Number(value);
  const today = pacificDateKey(start);
  let low = start;
  let high = start + 36 * 60 * 60 * 1000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (pacificDateKey(middle) === today) low = middle;
    else high = middle;
  }
  return high;
}

function aggregateModelUsage(events, model, now = Date.now(), provider = null) {
  const minuteAgo = now - 60_000;
  const today = pacificDateKey(now);
  const matching = events.filter((event) => {
    const timestamp = Date.parse(event.timestamp);
    return event.model === model
      && Number.isFinite(timestamp)
      && (!provider || !event.provider || event.provider === provider);
  });
  const minute = matching.filter((event) => Date.parse(event.timestamp) >= minuteAgo);
  const day = matching.filter((event) => pacificDateKey(event.timestamp) === today);
  const blockedUntil = matching.reduce((latest, event) => {
    const timestamp = Date.parse(event.timestamp);
    const retryAfterMs = Number(event.retryAfterMs);
    return Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.max(latest, timestamp + retryAfterMs)
      : latest;
  }, 0);
  const latestRateLimitEvent = [...matching]
    .reverse()
    .find((event) => event.rateLimit && typeof event.rateLimit === 'object');
  const rateLimit = latestRateLimitEvent
    ? {
        ...latestRateLimitEvent.rateLimit,
        observedAt: Date.parse(latestRateLimitEvent.timestamp),
      }
    : null;

  return {
    requestsMinute: minute.length,
    tokensMinute: minute.reduce((total, event) =>
      total + Math.max(0, Number(event.inputTokens) || 0) + Math.max(0, Number(event.outputTokens) || 0), 0),
    requestsDay: day.length,
    dailyResetAt: nextPacificMidnight(now),
    blockedUntil,
    rateLimit,
    success: matching.length ? matching[matching.length - 1].success : null,
  };
}

module.exports = { aggregateModelUsage, nextPacificMidnight, pacificDateKey };
