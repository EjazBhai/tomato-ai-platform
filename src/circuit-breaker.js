/**
 * Per-Provider 3-State Circuit Breaker (Hystrix / Release It! pattern)
 * States: CLOSED -> OPEN (after failureThreshold consecutive failures) -> HALF_OPEN (after cooldownMs) -> CLOSED (on probe success)
 */

export const CB_STATE = {
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN',
};

export class CircuitBreakerRegistry {
  constructor({ failureThreshold = 3, cooldownMs = 15_000 } = {}) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.breakers = new Map();
  }

  _get(providerName) {
    let b = this.breakers.get(providerName);
    if (!b) {
      b = {
        provider: providerName,
        state: CB_STATE.CLOSED,
        failures: 0,
        successes: 0,
        totalRequests: 0,
        totalFailures: 0,
        lastFailureAt: null,
        openedAt: null,
        halfOpenInFlight: false,
      };
      this.breakers.set(providerName, b);
    }
    return b;
  }

  canRequest(providerName) {
    const b = this._get(providerName);
    if (b.state === CB_STATE.CLOSED) return true;
    if (b.state === CB_STATE.OPEN) {
      const elapsed = Date.now() - (b.openedAt || 0);
      if (elapsed >= this.cooldownMs) {
        b.state = CB_STATE.HALF_OPEN;
        b.halfOpenInFlight = false;
      } else {
        return false;
      }
    }
    if (b.state === CB_STATE.HALF_OPEN) {
      if (b.halfOpenInFlight) return false;
      b.halfOpenInFlight = true;
      return true;
    }
    return true;
  }

  recordSuccess(providerName) {
    const b = this._get(providerName);
    b.totalRequests += 1;
    b.successes += 1;
    b.failures = 0;
    b.halfOpenInFlight = false;
    if (b.state === CB_STATE.HALF_OPEN || b.state === CB_STATE.OPEN) {
      b.state = CB_STATE.CLOSED;
      b.openedAt = null;
    }
  }

  recordFailure(providerName, { isChaos = false } = {}) {
    const b = this._get(providerName);
    b.totalRequests += 1;
    b.totalFailures += 1;
    b.halfOpenInFlight = false;
    b.lastFailureAt = new Date().toISOString();

    // Per-request chaos header simulates a single-request outage without permanently tripping breaker
    // unless you want to inspect normal failures. Still count totalFailures for visibility.
    if (isChaos) return;

    b.failures += 1;
    if (b.state === CB_STATE.HALF_OPEN || b.failures >= this.failureThreshold) {
      b.state = CB_STATE.OPEN;
      b.openedAt = Date.now();
    }
  }

  getStatus(providerName) {
    if (providerName) return { ...this._get(providerName) };
    const out = {};
    for (const [name, b] of this.breakers.entries()) {
      // Refresh OPEN->HALF_OPEN hint
      let state = b.state;
      let cooldownRemainingMs = 0;
      if (state === CB_STATE.OPEN) {
        const rem = this.cooldownMs - (Date.now() - (b.openedAt || 0));
        if (rem <= 0) {
          state = CB_STATE.HALF_OPEN;
          cooldownRemainingMs = 0;
        } else {
          cooldownRemainingMs = rem;
        }
      }
      out[name] = { ...b, state, cooldownRemainingMs };
    }
    return out;
  }

  reset(providerName) {
    if (providerName) {
      this.breakers.delete(providerName);
    } else {
      this.breakers.clear();
    }
  }
}
