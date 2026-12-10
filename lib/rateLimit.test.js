'use strict';

const { expect } = require('chai');
const { rateLimitReset } = require('./rateLimit');

const now = Date.UTC(2026, 11, 10, 12, 0, 0);
const error429 = (extendedPayload) => ({ response: { status: 429, data: { errorType: 'RATE_LIMIT_EXCEEDED', extendedPayload } } });

describe('rateLimitReset', () => {
  it('pauses until limitReset of the answer', () => {
    const reset = Date.UTC(2026, 11, 11, 0, 0, 0);
    expect(rateLimitReset(error429({ requestCountLimit: 1450, limitReset: reset }), now)).to.equal(reset);
  });

  it('pauses 10 min when limitReset is missing, past or implausible', () => {
    expect(rateLimitReset(error429(undefined), now)).to.equal(now + 10 * 60 * 1000);
    expect(rateLimitReset(error429({ limitReset: now - 1000 }), now)).to.equal(now + 10 * 60 * 1000);
    expect(rateLimitReset(error429({ limitReset: now + 2 * 24 * 60 * 60 * 1000 }), now)).to.equal(now + 10 * 60 * 1000);
  });

  it('does not pause for other errors', () => {
    expect(rateLimitReset({ response: { status: 503, data: {} } }, now)).to.equal(0);
    expect(rateLimitReset(new Error('ECONNRESET'), now)).to.equal(0);
  });
});
