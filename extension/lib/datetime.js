// Pure local date/time parsing and validation helpers.

function pad(number) {
    return String(number).padStart(2, '0');
}

function isRealDate(year, month, day) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day))
        return false;
    if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31)
        return false;
    const check = new Date(year, month - 1, day, 12, 0, 0, 0);
    return check.getFullYear() === year &&
        check.getMonth() === month - 1 &&
        check.getDate() === day;
}

/**
 * Parse a strict YYYY-MM-DD date. Returns {year, month, day} or null.
 */
export function parseDateYMD(text) {
    if (typeof text !== 'string')
        return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
    if (!match)
        return null;

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (!isRealDate(year, month, day))
        return null;

    return {year, month, day};
}

/**
 * Parse a 24-hour HH:MM time. One-digit hours are accepted and normalized.
 * Returns {hour, minute} or null.
 */
export function parseTimeHM(text) {
    if (typeof text !== 'string')
        return null;
    const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
    if (!match)
        return null;

    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59)
        return null;

    return {hour, minute};
}

/**
 * Convert local date and time parts to epoch seconds. Rejects nonexistent
 * local times (for example the skipped hour at a daylight-saving change).
 */
export function toLocalEpoch(dateParts, timeParts) {
    if (!dateParts || !timeParts)
        return null;

    const date = new Date(
        dateParts.year,
        dateParts.month - 1,
        dateParts.day,
        timeParts.hour,
        timeParts.minute,
        0,
        0
    );
    if (Number.isNaN(date.getTime()))
        return null;

    if (date.getFullYear() !== dateParts.year ||
        date.getMonth() !== dateParts.month - 1 ||
        date.getDate() !== dateParts.day ||
        date.getHours() !== timeParts.hour ||
        date.getMinutes() !== timeParts.minute)
        return null;

    return date.getTime() / 1000;
}

export function splitLocalEpoch(epochSeconds) {
    const date = new Date(Number(epochSeconds) * 1000);
    if (Number.isNaN(date.getTime()))
        return null;
    return {
        date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
        time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
    };
}

export function todayLocalYMD(nowMs = Date.now()) {
    const date = new Date(nowMs);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function epochFromLocalFields(dateText, timeText) {
    const date = parseDateYMD(dateText);
    const time = parseTimeHM(timeText);
    if (!date || !time)
        return null;
    return toLocalEpoch(date, time);
}

export function isFutureEpoch(epochSeconds, nowSeconds = Date.now() / 1000, slackSeconds = 2) {
    return Number(epochSeconds) > nowSeconds + slackSeconds;
}

/**
 * Parse a positive duration in minutes. Accepts whole or decimal minutes.
 */
export function parseDurationMinutes(text) {
    if (typeof text !== 'string')
        return null;
    const trimmed = text.trim();
    if (!/^\d+(?:\.\d+)?$/.test(trimmed))
        return null;
    const minutes = Number(trimmed);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 525600)
        return null;
    return Math.round(minutes * 60);
}

export function nowLocalParts(nowMs = Date.now()) {
    const date = new Date(nowMs);
    return {
        date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
        time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
    };
}

/**
 * Default start for the "Earlier" option: 15 minutes before now, rounded to minute.
 */
export function earlierDefault(nowMs = Date.now()) {
    return nowLocalParts(nowMs - 15 * 60 * 1000);
}
