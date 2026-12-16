// ── Web Push sending ─────────────────────────────────────────────
// Thin wrapper over web-push: VAPID config from env, delivery options that make
// an alert behave like an alert (high urgency, expires at the farm's midnight)
// and a three-way outcome the sender can act on. Ported from mycultivar, which
// sends with web-push's default four-week TTL: far too long for "today" alerts.
const webpush = require('web-push')
const { isAllowedPushEndpoint } = require('./pushEndpoints')
const { vapidPublicKey, vapidPrivateKey, vapidSubject } = require('../config/env')

const REQUEST_TIMEOUT_MS = 15000

interface PushSubscriptionRow {
  endpoint: string
  p256dh: string
  auth: string
}

interface SendOptions {
  /** Seconds the push service may hold the message; after that it is dropped. */
  ttl: number
  /** Replaces an older undelivered push with the same topic (URL-safe, max 32). */
  topic?: string
}

type PushOutcome =
  /** The push service accepted it (2xx). */
  | { outcome: 'sent' }
  /** The subscription no longer exists (404/410): delete it. */
  | { outcome: 'gone'; statusCode: number }
  /** Network error or push-service 4xx/5xx: try again on a later run. */
  | { outcome: 'failed'; statusCode?: number; error: string }

function isPushConfigured(): boolean {
  return !!(vapidPublicKey && vapidPrivateKey && vapidSubject)
}

async function sendPush(
  subscription: PushSubscriptionRow,
  payload: object,
  { ttl, topic }: SendOptions
): Promise<PushOutcome> {
  // Defence in depth: a stored endpoint that is not a known push service is never
  // called (the subscribe route checks too); the caller deletes it like a dead phone
  if (!isAllowedPushEndpoint(subscription.endpoint)) return { outcome: 'gone', statusCode: 0 }
  try {
    await webpush.sendNotification(
      {
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth },
      },
      JSON.stringify(payload),
      {
        TTL: Math.max(0, Math.floor(ttl)),
        urgency: 'high',
        topic,
        timeout: REQUEST_TIMEOUT_MS,
        vapidDetails: {
          subject: vapidSubject,
          publicKey: vapidPublicKey,
          privateKey: vapidPrivateKey,
        },
      }
    )
    return { outcome: 'sent' }
  } catch (err) {
    const statusCode = err.statusCode || err.status
    if (statusCode === 404 || statusCode === 410) return { outcome: 'gone', statusCode }
    return { outcome: 'failed', statusCode, error: err.message || String(err) }
  }
}

module.exports = { isPushConfigured, sendPush }
