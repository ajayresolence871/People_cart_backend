# Razorpay checkout reconciliation

The reconciliation worker is a one-shot command. It is not an unauthenticated HTTP endpoint and does not run as an in-process timer.

1. Apply the additive Prisma migration before deploying the worker.
2. Configure the backend database connection and Razorpay server credentials in the worker environment. Never pass secrets as command-line arguments.
3. Invoke `npm run razorpay:reconcile` periodically from the deployment scheduler (for example, every minute). The command processes at most 25 attempts by default. Set `RAZORPAY_RECONCILE_BATCH_SIZE` to an integer from 1 through 100 to change the bounded batch size.
4. Multiple worker instances may run safely: PostgreSQL claims rows with `FOR UPDATE SKIP LOCKED` and a durable lease. A crashed worker's lease expires, allowing a later run to retry.
5. Monitor the summary and nonzero exit status. Exit code 2 indicates attempts waiting on gateway state or conflicts requiring retry/operational review; exit code 1 indicates a worker/configuration failure.

The worker performs gateway requests outside database transactions. It finalizes a verified captured payment and captures one authorized payment according to the existing expiry policy. Razorpay's documented Orders API does not provide an operation that permanently closes an unpaid order. Therefore, an existing order with no payments or only failed/cancelled attempts is retained in an explicit manual-review state and retried; stock is not released because a later payment may still be accepted. An attempt with no gateway order may be released only when it has no ambiguous claim and no gateway-creation-started marker. The migration backfills existing attempts conservatively because older releases could clear a claim after an ambiguous response. Unknown gateway state, multiple/conflicting payments, and late captured payments are retained for retry or operational review; the worker does not issue refunds. For household checkout it leaves the shared basket intact on cancellation, uncertainty, or failed finalization and clears the reserved snapshot rows only in the successful order-finalization transaction.

The scheduler is deployment-specific and must be configured by the operator. No scheduler, daemon, or public reconciliation route is installed by this change.
