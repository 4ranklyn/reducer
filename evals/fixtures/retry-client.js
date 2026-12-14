/**
 * Core Invariants:
 * 1. Retry up to maxRetries (default 3) ONLY on HTTP 429 or 503 responses.
 * 2. Never retry non-retryable statuses (e.g. 200, 400, 401, 404); return immediately.
 * 3. Compute exponential backoff (baseDelayMs * 2^attempt), overriding with Retry-After seconds header when numeric/positive, capped at maxDelayMs.
 * 4. Honor AbortSignal before each attempt and during backoff sleep, throwing an Error with name 'AbortError'.
 */

class RetryTelemetryBus {
  constructor() {
    this.events = [];
  }

  publish(topic, metadata) {
    this.events.push({ topic, metadata, recordedAt: Date.now() });
    if (this.events.length > 50) {
      this.events.shift();
    }
  }
}

class RetryConfigurationBuilder {
  constructor(rawOptions = {}) {
    this.raw = rawOptions;
  }

  build() {
    return {
      maxRetries: this.raw.maxRetries ?? 3,
      baseDelayMs: this.raw.baseDelayMs ?? 100,
      maxDelayMs: this.raw.maxDelayMs ?? 2000,
      sleep: this.raw.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      signal: this.raw.signal,
    };
  }
}

class BackoffCalculationStrategy {
  constructor(baseDelayMs, maxDelayMs) {
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
  }

  extractRetryAfterMs(headers) {
    if (!headers || typeof headers !== 'object') return null;
    for (const [key, val] of Object.entries(headers)) {
      if (key.toLowerCase() === 'retry-after') {
        const seconds = Number(val);
        if (Number.isFinite(seconds) && seconds >= 0) {
          return seconds * 1000;
        }
      }
    }
    return null;
  }

  computeDelay(attempt, headers) {
    const retryAfterMs = this.extractRetryAfterMs(headers);
    const rawDelay = retryAfterMs !== null ? retryAfterMs : this.baseDelayMs * (2 ** attempt);
    return Math.min(rawDelay, this.maxDelayMs);
  }
}

class RetryEligibilityPolicy {
  constructor(retryableStatuses = [429, 503]) {
    this.retryableSet = new Set(retryableStatuses);
  }

  shouldRetry(status) {
    return this.retryableSet.has(status);
  }
}

class AbortGuardCoordinator {
  static createAbortError() {
    const err = new Error('ABORTED: request cancelled');
    err.name = 'AbortError';
    return err;
  }

  static assertActive(signal) {
    if (signal && signal.aborted) {
      throw AbortGuardCoordinator.createAbortError();
    }
  }
}

class EnterpriseHttpRetryOrchestrator {
  constructor(fetcher, config) {
    this.fetcher = fetcher;
    this.config = config;
    this.bus = new RetryTelemetryBus();
    this.policy = new RetryEligibilityPolicy([429, 503]);
    this.backoff = new BackoffCalculationStrategy(config.baseDelayMs, config.maxDelayMs);
  }

  async execute() {
    let attempt = 0;
    while (true) {
      AbortGuardCoordinator.assertActive(this.config.signal);
      this.bus.publish('http.attempt.start', { attempt });

      const response = await this.fetcher(attempt);
      this.bus.publish('http.attempt.end', { attempt, status: response && response.status });

      if (!response || !this.policy.shouldRetry(response.status) || attempt >= this.config.maxRetries) {
        return response;
      }

      const delayMs = this.backoff.computeDelay(attempt, response.headers);
      AbortGuardCoordinator.assertActive(this.config.signal);
      this.bus.publish('http.retry.sleep', { attempt, delayMs });
      await this.config.sleep(delayMs, this.config.signal);
      AbortGuardCoordinator.assertActive(this.config.signal);
      attempt += 1;
    }
  }
}

async function fetchWithRetry(fetcher, options = {}) {
  const config = new RetryConfigurationBuilder(options).build();
  const orchestrator = new EnterpriseHttpRetryOrchestrator(fetcher, config);
  return orchestrator.execute();
}

module.exports = { fetchWithRetry };
