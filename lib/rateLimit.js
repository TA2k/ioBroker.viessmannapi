'use strict';

// Pause after a 429 whose answer names no reset time
const DEFAULT_PAUSE = 10 * 60 * 1000;
// A reset time further ahead than the daily limit is not trusted
const MAX_PAUSE = 24 * 60 * 60 * 1000;

/**
 * Tells until when API requests pause after an error. The Viessmann API answers 429
 * RATE_LIMIT_EXCEEDED with extendedPayload.limitReset, the end of the limit window in ms.
 *
 * @param {any} error error of the request
 * @param {number} now current time in ms
 * @returns {number} time in ms until which requests pause, 0 if the error is no rate limit
 */
function rateLimitReset(error, now) {
  if (!error || !error.response || error.response.status !== 429) {
    return 0;
  }
  const payload = error.response.data && error.response.data.extendedPayload;
  const reset = Number(payload && payload.limitReset);
  if (reset > now && reset <= now + MAX_PAUSE) {
    return reset;
  }
  return now + DEFAULT_PAUSE;
}

module.exports = { rateLimitReset };
