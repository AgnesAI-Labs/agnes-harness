/**
 * Where the GitHub Source reads notifications from. GitHub can list a notification a minute or more after the activity it
 * reports, so the notification cursor lags each round's start by `NOTIFICATION_LAG_MS` and serves only to list
 * notifications: a notified Issue or PR is read from its own read position, or from the notification cursor when it was
 * never read. What the overlap reads again keeps its Trigger ID, so it is taken in once.
 */

/** How late a notification may come after the activity it reports and still be listed. */
const NOTIFICATION_LAG_MS = 10 * 60_000

/** The notification cursor after a round that started at `started` and listed from `listed`; it never moves back. */
export function notificationCursor(listed: string, started: string): string {
  return new Date(Math.max(Date.parse(listed), Date.parse(started) - NOTIFICATION_LAG_MS)).toISOString()
}
