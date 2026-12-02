export interface ParsedCronField {
  readonly values: ReadonlySet<number>;
  readonly wildcard: boolean;
}

export interface ParsedCronExpression {
  readonly source: string;
  readonly second: ParsedCronField;
  readonly minute: ParsedCronField;
  readonly hour: ParsedCronField;
  readonly dayOfMonth: ParsedCronField;
  readonly month: ParsedCronField;
  readonly dayOfWeek: ParsedCronField;
}

export interface CronTimeOptions {
  utc?: boolean;
  timezone?: string;
}

const CRON_ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

function parseTokenValue(
  raw: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  normalizeSevenToZero = false
): number {
  const lower = raw.trim().toLowerCase();
  let val: number;
  if (aliases && lower in aliases) {
    val = aliases[lower]!;
  } else {
    if (!/^\d+$/.test(lower)) {
      throw new Error(`Invalid cron field token "${raw}"`);
    }
    val = Number(lower);
  }
  if (normalizeSevenToZero && val === 7) {
    val = 0;
  }
  if (val < min || val > max) {
    throw new Error(
      `Cron field value ${val} out of bounds [${min}..${max}] in "${raw}"`
    );
  }
  return val;
}

function parseField(
  expr: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  normalizeSevenToZero = false
): ParsedCronField {
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new Error('Empty cron field');
  }
  const wildcard = trimmed === '*';
  const values = new Set<number>();

  const parts = trimmed.split(',');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!.trim();
    if (!part) {
      throw new Error(`Invalid empty list entry in cron field "${expr}"`);
    }

    const slashIdx = part.indexOf('/');
    const rangePart = slashIdx === -1 ? part : part.slice(0, slashIdx);
    const stepPart = slashIdx === -1 ? null : part.slice(slashIdx + 1);

    let step = 1;
    if (stepPart !== null) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`Invalid cron step "${stepPart}" in "${expr}"`);
      }
      step = Number(stepPart);
      if (step <= 0) {
        throw new Error(`Cron step must be > 0 in "${expr}"`);
      }
    }

    let start: number;
    let end: number;

    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const dashParts = rangePart.split('-');
      if (dashParts.length !== 2) {
        throw new Error(`Invalid cron range "${rangePart}" in "${expr}"`);
      }
      start = parseTokenValue(
        dashParts[0]!,
        min,
        max,
        aliases,
        normalizeSevenToZero
      );
      end = parseTokenValue(
        dashParts[1]!,
        min,
        max,
        aliases,
        normalizeSevenToZero
      );
      if (start > end) {
        throw new Error(`Invalid cron range ${start}-${end} in "${expr}"`);
      }
    } else {
      start = parseTokenValue(
        rangePart,
        min,
        max,
        aliases,
        normalizeSevenToZero
      );
      end = stepPart !== null ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }

  return { values, wildcard };
}

/**
 * Parses a standard 5-field (`min hour dom month dow`) or 6-field
 * (`sec min hour dom month dow`) cron expression or `@daily`/`@hourly`/etc. alias.
 */
export function parseCronExpression(pattern: string): ParsedCronExpression {
  const trimmed = pattern.trim();
  const expanded = CRON_ALIASES[trimmed.toLowerCase()] ?? trimmed;
  const fields = expanded.split(/\s+/);

  if (fields.length !== 5 && fields.length !== 6) {
    throw new Error(
      `Invalid cron expression "${pattern}": expected 5 or 6 fields, got ${fields.length}`
    );
  }

  const hasSeconds = fields.length === 6;
  const second = hasSeconds
    ? parseField(fields[0]!, 0, 59)
    : parseField('0', 0, 59);
  const minute = parseField(fields[hasSeconds ? 1 : 0]!, 0, 59);
  const hour = parseField(fields[hasSeconds ? 2 : 1]!, 0, 23);
  const dayOfMonth = parseField(fields[hasSeconds ? 3 : 2]!, 1, 31);
  const month = parseField(fields[hasSeconds ? 4 : 3]!, 1, 12, MONTH_ALIASES);
  const dayOfWeek = parseField(
    fields[hasSeconds ? 5 : 4]!,
    0,
    7,
    DOW_ALIASES,
    true
  );

  return {
    source: pattern,
    second,
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
  };
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();
const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getTimeZoneFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
    dtfCache.set(timezone, fmt);
  }
  return fmt;
}

interface DateFields {
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dow: number;
}

function extractDateFields(ms: number, options: CronTimeOptions): DateFields {
  const d = new Date(ms);
  if (options.timezone) {
    const fmt = getTimeZoneFormatter(options.timezone);
    const parts = fmt.formatToParts(d);
    let month = 1;
    let day = 1;
    let hour = 0;
    let minute = 0;
    let second = 0;
    let dow = 0;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      switch (p.type) {
        case 'month':
          month = Number(p.value);
          break;
        case 'day':
          day = Number(p.value);
          break;
        case 'hour': {
          const h = Number(p.value);
          hour = h === 24 ? 0 : h;
          break;
        }
        case 'minute':
          minute = Number(p.value);
          break;
        case 'second':
          second = Number(p.value);
          break;
        case 'weekday':
          dow = WEEKDAY_MAP[p.value] ?? 0;
          break;
      }
    }
    return { month, day, hour, minute, second, dow };
  }

  if (options.utc) {
    return {
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
      dow: d.getUTCDay(),
    };
  }

  return {
    month: d.getMonth() + 1,
    day: d.getDate(),
    hour: d.getHours(),
    minute: d.getMinutes(),
    second: d.getSeconds(),
    dow: d.getDay(),
  };
}

function matchesDay(parsed: ParsedCronExpression, f: DateFields): boolean {
  const domMatch = parsed.dayOfMonth.values.has(f.day);
  const dowMatch = parsed.dayOfWeek.values.has(f.dow);
  // Standard Vixie cron semantics: if both DOM and DOW are restricted (non-*),
  // match when EITHER matches; if one is wildcard, match the restricted one.
  if (!parsed.dayOfMonth.wildcard && !parsed.dayOfWeek.wildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

/**
 * Checks whether a given `Date` satisfies a parsed cron expression.
 */
export function matchesCronDate(
  parsed: ParsedCronExpression,
  date: Date,
  options: CronTimeOptions = {}
): boolean {
  const f = extractDateFields(date.getTime(), options);
  return (
    parsed.month.values.has(f.month) &&
    matchesDay(parsed, f) &&
    parsed.hour.values.has(f.hour) &&
    parsed.minute.values.has(f.minute) &&
    parsed.second.values.has(f.second)
  );
}

/**
 * Computes the next execution `Date` strictly after `from` for a cron expression.
 */
export function getNextCronDate(
  patternOrParsed: string | ParsedCronExpression,
  from: Date = new Date(),
  options: CronTimeOptions = {}
): Date {
  const parsed =
    typeof patternOrParsed === 'string'
      ? parseCronExpression(patternOrParsed)
      : patternOrParsed;

  // Validate timezone upfront if provided
  if (options.timezone) {
    getTimeZoneFormatter(options.timezone);
  }

  // Start at the next whole second after `from`
  let cursorMs = Math.floor(from.getTime() / 1000) * 1000 + 1000;
  const maxMs = cursorMs + 4 * 366 * 24 * 60 * 60 * 1000; // 4-year leap cycle cap
  let iterations = 0;
  const maxIterations = 250_000;

  while (cursorMs <= maxMs && iterations < maxIterations) {
    iterations++;
    const f = extractDateFields(cursorMs, options);

    if (!parsed.month.values.has(f.month)) {
      // Skip ahead by remaining days in current month or 1 day cleanly
      cursorMs += (24 - f.hour) * 3600_000 - f.minute * 60_000 - f.second * 1000;
      continue;
    }

    if (!matchesDay(parsed, f)) {
      cursorMs += (24 - f.hour) * 3600_000 - f.minute * 60_000 - f.second * 1000;
      continue;
    }

    if (!parsed.hour.values.has(f.hour)) {
      cursorMs += (60 - f.minute) * 60_000 - f.second * 1000;
      continue;
    }

    if (!parsed.minute.values.has(f.minute)) {
      cursorMs += (60 - f.second) * 1000;
      continue;
    }

    if (!parsed.second.values.has(f.second)) {
      cursorMs += 1000;
      continue;
    }

    return new Date(cursorMs);
  }

  throw new Error(
    `Unable to find next valid execution date for cron expression "${parsed.source}"`
  );
}
