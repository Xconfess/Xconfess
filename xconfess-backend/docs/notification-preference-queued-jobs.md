# Notification preferences vs. already-queued jobs (#2556)

A preference can change between the moment a notification job is queued and
the moment the worker delivers it. The policy:

1. **The preference at delivery time wins.** `NotificationProcessor` calls
   `NotificationService.shouldDispatch(userId, type, 'email')` at the start of
   **every attempt**, before any delivery side effect. That covers first
   pickup, BullMQ retries and DLQ replays. A user who turns email off while a
   job is queued or waiting to retry does not get the email. A user who turns
   it back on before pickup does.
2. **Critical security notices are explicit.** Types in
   `SECURITY_NOTIFICATION_TYPES` (currently `security_alert`) bypass
   preferences, quiet hours and the enqueue-time gate. Each bypass increments
   `notification_preference_bypassed_total{reason="critical_security_notice"}`.
   They do not read the preference store at all, so a preference-store outage
   cannot block them.
3. **A failed preference lookup is retried, not guessed.** `shouldDispatch`
   lets lookup errors propagate (unlike the lenient `shouldDeliverEmail`,
   which still fails closed). The worker increments
   `notification_preference_check_failed_total` and throws a generic error, so
   the job stays retryable. If it never recovers, the normal retry budget moves
   the job to the DLQ.
4. A job skipped because of a preference completes normally (no retry, no
   DLQ) and increments
   `notification_delivery_skipped_total{reason="preference_disabled_at_pickup"}`.

Logs only carry job id, user id, notification type and error class names.
They never carry titles, message bodies, recipient addresses or raw database
or provider errors.
