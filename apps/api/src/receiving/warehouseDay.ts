// The warehouse calendar day. The warehouse is in Denmark, so a report day
// runs from midnight to midnight Europe/Copenhagen time (CET in winter, CEST
// in summer), not UTC. Uses the built-in Intl time zone data; no library.

export const WAREHOUSE_TIME_ZONE = "Europe/Copenhagen";

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

// Milliseconds the zone is ahead of UTC at `instant` (e.g. +1h for CET).
function zoneOffsetMs(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((part) => part.type === type)!.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));

  return asUtc - (instant - (instant % 1000));
}

// The UTC instant of local midnight at the start of the given calendar day.
// Danish clock changes happen at 02:00/03:00, so midnight always exists once.
function localMidnight(year: number, month: number, day: number, timeZone: string) {
  const wallClock = Date.UTC(year, month - 1, day);
  let instant = wallClock - zoneOffsetMs(wallClock, timeZone);
  // A second pass corrects the offset when the first guess fell on the other
  // side of a clock change.
  instant = wallClock - zoneOffsetMs(instant, timeZone);

  return instant;
}

// For "YYYY-MM-DD": the day's start (inclusive) and the next day's start
// (exclusive) as UTC Dates. Returns null for a malformed or impossible date
// such as 2026-02-30.
export function warehouseDayRange(date: string, timeZone = WAREHOUSE_TIME_ZONE) {
  const match = DATE_PATTERN.exec(date);

  if (!match) {
    return null;
  }

  const [year, month, day] = match.slice(1).map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));

  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  const next = new Date(Date.UTC(year, month - 1, day + 1));

  return {
    start: new Date(localMidnight(year, month, day, timeZone)),
    end: new Date(
      localMidnight(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timeZone),
    ),
  };
}

// The warehouse calendar date ("YYYY-MM-DD") of an instant.
export function warehouseDate(instant: Date, timeZone = WAREHOUSE_TIME_ZONE) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);
}
