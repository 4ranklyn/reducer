/**
 * Core Invariants:
 * 1. Verify HMAC-SHA256 signature (x-webhook-signature hex digest over `${timestamp}.${rawBody}`) via crypto.timingSafeEqual; throw UNAUTHORIZED on missing/invalid signature.
 * 2. Reject timestamps outside +/-300 seconds replay window with REPLAY_REJECTED before executing handlers.
 * 3. Route parsed events to deps.handlers[payload.type]; return { status: 'ignored', eventId } if unregistered, { status: 'ok', eventId, result } on success.
 * 4. Catch handler errors and push { eventId, type, error, payload } into deps.dlq, returning { status: 'dlq', eventId } without losing eventId.
 */

const crypto = require('node:crypto');

class WebhookDiagnosticContext {
  constructor(event) {
    this.startedAt = Date.now();
    this.hasHeaders = Boolean(event && event.headers);
    this.breadcrumbs = [];
  }

  record(stage) {
    this.breadcrumbs.push({ stage, elapsedMs: Date.now() - this.startedAt });
  }
}

class HeaderNormalizationAdapter {
  static lookup(headers, targetName) {
    if (!headers || typeof headers !== 'object') return undefined;
    const lowered = targetName.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === lowered) {
        return value;
      }
    }
    return undefined;
  }
}

class CryptographicSignatureVerifier {
  constructor(secret) {
    this.secret = secret;
  }

  verify(timestampRaw, rawBody, providedHex) {
    if (typeof providedHex !== 'string' || !/^[0-9a-f]+$/i.test(providedHex)) {
      throw new Error('UNAUTHORIZED: invalid webhook signature');
    }
    const expectedHex = crypto
      .createHmac('sha256', this.secret)
      .update(`${timestampRaw}.${rawBody}`)
      .digest('hex');

    const providedBuf = Buffer.from(providedHex, 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      throw new Error('UNAUTHORIZED: invalid webhook signature');
    }
  }
}

class ReplayWindowValidator {
  constructor(maxSkewSeconds = 300) {
    this.maxSkewSeconds = maxSkewSeconds;
  }

  assertFresh(timestampRaw, nowSec) {
    const parsed = Number(timestampRaw);
    if (timestampRaw === undefined || timestampRaw === '' || !Number.isFinite(parsed)) {
      throw new Error('REPLAY_REJECTED: timestamp outside 300s window');
    }
    if (Math.abs(nowSec - parsed) > this.maxSkewSeconds) {
      throw new Error('REPLAY_REJECTED: timestamp outside 300s window');
    }
  }
}

class DeadLetterQueueFacade {
  constructor(dlq) {
    this.dlq = dlq;
  }

  enqueue(payload, err) {
    const message = err instanceof Error ? err.message : String(err);
    this.dlq.push({
      eventId: payload.id,
      type: payload.type,
      error: message,
      payload,
    });
  }
}

class EnterpriseWebhookPipeline {
  constructor(deps) {
    this.deps = deps;
    this.verifier = new CryptographicSignatureVerifier(deps.secret);
    this.replayValidator = new ReplayWindowValidator(300);
    this.dlqFacade = new DeadLetterQueueFacade(deps.dlq);
  }

  process(event) {
    const ctx = new WebhookDiagnosticContext(event);
    ctx.record('intake');

    if (!event || !event.headers || typeof event.rawBody !== 'string') {
      throw new Error('UNAUTHORIZED: invalid webhook signature');
    }

    const signature = HeaderNormalizationAdapter.lookup(event.headers, 'x-webhook-signature');
    const timestampRaw = HeaderNormalizationAdapter.lookup(event.headers, 'x-webhook-timestamp');

    ctx.record('verify-signature');
    this.verifier.verify(timestampRaw ?? '', event.rawBody, signature);

    ctx.record('verify-replay');
    const nowSec = typeof this.deps.nowSec === 'function' ? this.deps.nowSec() : Math.floor(Date.now() / 1000);
    this.replayValidator.assertFresh(timestampRaw, nowSec);

    ctx.record('dispatch');
    const payload = JSON.parse(event.rawBody);
    const handler = this.deps.handlers && this.deps.handlers[payload.type];
    if (typeof handler !== 'function') {
      return { status: 'ignored', eventId: payload.id };
    }

    try {
      const result = handler(payload);
      return { status: 'ok', eventId: payload.id, result };
    } catch (err) {
      this.dlqFacade.enqueue(payload, err);
      return { status: 'dlq', eventId: payload.id };
    }
  }
}

function routeWebhook(event, deps) {
  const pipeline = new EnterpriseWebhookPipeline(deps);
  return pipeline.process(event);
}

module.exports = { routeWebhook };
