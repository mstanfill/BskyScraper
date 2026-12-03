// Calendar-day and time-zone helpers (no libraries; uses Intl).

const DAY_MS = 86400000;
const formatters = new Map();

function formatter(tz) {
  if (!formatters.has(tz)) {
    formatters.set(
      tz,
      new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    );
  }
  return formatters.get(tz);
}

export function isValidTimeZone(tz) {
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

// Offset of `tz` from UTC at the instant `utcMs`, in ms (local minus UTC).
function offsetMs(utcMs, tz) {
  const p = {};
  for (const part of formatter(tz).formatToParts(new Date(utcMs))) p[part.type] = part.value;
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

function parseDay(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day || "");
  if (!m) throw new Error(`"${day}" isn't a date in YYYY-MM-DD form.`);
  return [+m[1], +m[2], +m[3]];
}

// Epoch ms of midnight at the start of `day` (YYYY-MM-DD) in time zone `tz`.
export function zonedMidnight(day, tz = "UTC") {
  const [y, m, d] = parseDay(day);
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - offsetMs(guess, tz);
  t = guess - offsetMs(t, tz); // second pass settles DST changes
  return t;
}

export function addDays(day, n) {
  const [y, m, d] = parseDay(day);
  return new Date(Date.UTC(y, m - 1, d) + n * DAY_MS).toISOString().slice(0, 10);
}

// [start, end) of a calendar day in `tz`, as epoch ms.
export function dayRangeUtc(day, tz = "UTC") {
  return [zonedMidnight(day, tz), zonedMidnight(addDays(day, 1), tz)];
}

// Every YYYY-MM-DD from start to end, both included.
export function daysBetween(start, end) {
  const out = [];
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}

// UTC ISO-8601 with milliseconds, e.g. 2024-03-15T00:00:00.000Z.
export function isoMs(ms) {
  return new Date(ms).toISOString();
}

export function timeZones() {
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return zones.filter((z) => z !== "UTC");
}

export function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
