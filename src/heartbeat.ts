export const HEARTBEAT_MS = 500;
export const STALE_AFTER_MS = 2_000;
export const TICK_MS = 5_000;
export const PAY_AHEAD_MS = 2_500;
export const PAYMENT_GRACE_MS = 3_000;

export function mayStartTick(
  now: number,
  student: number,
  tutor: number,
  transportConnected: boolean,
) {
  return transportConnected &&
    now - student >= 0 && now - student < STALE_AFTER_MS &&
    now - tutor >= 0 && now - tutor < STALE_AFTER_MS;
}
