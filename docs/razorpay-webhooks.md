# Razorpay webhooks

The public receiver is `POST /api/payments/razorpay/webhook`. Configure the Razorpay Dashboard webhook URL to this path and configure a dedicated `RAZORPAY_WEBHOOK_SECRET` in the backend environment. This secret is separate from `RAZORPAY_KEY_SECRET`. Never put either secret in Flutter.

Subscribe initially to `payment.captured`, `order.paid`, `payment.authorized`, and `payment.failed`. Razorpay signs the exact request bytes using HMAC-SHA256 and sends the digest in `X-Razorpay-Signature`. The endpoint preserves those bytes before JSON parsing, verifies the signature, and stores only event/payment/order identifiers, the event type, account ID, and a body digest; it does not retain the full webhook payload or signature. `x-razorpay-event-id` is used for deduplication when supplied. Events without that header are stored independently and are made harmless by the payment finalizer's idempotency and row locks.

Webhook intake only acknowledges after the event row is durably inserted. If the same event ID is received with a different body digest, the original event remains unchanged, a separate conflict audit row is inserted once per conflicting digest, and the request receives HTTP 409. Conflict rows contain the event ID, original/conflicting SHA-256 digests, and receive timestamp, but never the body or signature. Processing is asynchronous. Run the one-shot worker periodically:

```powershell
npm run razorpay:webhooks
# On Windows PowerShell if npm.ps1 is blocked:
npm.cmd run razorpay:webhooks
```

Schedule this command at least once per minute in the deployment scheduler. The worker processes bounded batches (25 by default, configurable with `RAZORPAY_WEBHOOK_BATCH_SIZE`, maximum 100), claiming one row at a time so queued events do not consume leases. It renews the active PostgreSQL lease while processing and fences completion by the current claim token and unexpired lease. It never holds a database transaction open during a Razorpay request. Expired leases are eligible for a later worker run. PostgreSQL `FOR UPDATE SKIP LOCKED` prevents simultaneous claims; if a lease expires during a slow call, a newer claim wins and the old worker cannot finalize after its ownership check or overwrite the newer event result.

Gateway timeouts, rate limits, and server errors use exponential retry backoff capped at six hours. Invalid/inconsistent gateway payment responses go to `manual_review`. Gateway authentication/configuration failures go to `parked` and are not retried automatically. Unknown errors are recorded using sanitized error name/code and retried with the same bounded backoff. The worker exits with code 2 if a batch contains retries, parked/manual-review events, or lost claims; code 1 indicates worker setup/batch failure.

Monitor rows in `razorpay_webhook_events` with `processing_status` equal to `retry`, `parked`, or `manual_review`, along with age, `retry_count`, `last_outcome`, and `last_error`. Inspect conflicting event identities with:

```sql
SELECT event_id, original_digest, conflicting_digest, received_at
FROM razorpay_webhook_event_conflicts
ORDER BY received_at DESC;
```

For a parked event, first correct the server configuration and independently verify the payment/order state in Razorpay. Then an operator may explicitly requeue that event:

```sql
UPDATE razorpay_webhook_events
SET processing_status = 'retry', next_attempt_at = now(), processed_at = NULL,
    last_error = NULL, last_outcome = 'operator_retry',
    processing_claim_token = NULL, processing_claim_expires_at = NULL
WHERE id = '<event-uuid>' AND processing_status = 'parked';
```

For `manual_review`, investigate the recorded outcome and gateway state first; only requeue after resolving the cause. These SQL operations should be performed through the operator's approved database change process and recorded in the incident/audit trail. Manual-review events are not proof that an order was paid or refunded. Do not clear reservations or refund payments from webhook payloads alone. Also monitor worker failures and the Razorpay Dashboard webhook delivery logs.

Run database migrations before deploying the receiver and worker. Configure separate webhook secrets for Razorpay Test and Live modes if their Dashboard configurations use distinct secrets. This local implementation does not register the webhook URL in Razorpay, provide an operator UI, or automatically resolve manual-review events.
