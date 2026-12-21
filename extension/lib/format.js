// Pure formatting helpers. No GNOME imports so they can run under plain gjs.

export const DEFAULT_REPO_NAME = 'gnome-time-tracker-data';

export function toFiniteSeconds(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, number) : 0;
}

/**
 * Top-bar and running-timer clock. Minutes are never wrapped into hours:
 * 75 minutes is "75:00", 125 minutes is "125:09".
 */
export function formatClock(totalSeconds) {
    const whole = Math.floor(toFiniteSeconds(totalSeconds));
    const minutes = Math.floor(whole / 60);
    const seconds = whole % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Compact readable duration for lists and report totals.
 */
export function formatDuration(totalSeconds) {
    const whole = Math.floor(toFiniteSeconds(totalSeconds));
    const hours = Math.floor(whole / 3600);
    const minutes = Math.floor((whole % 3600) / 60);
    const seconds = whole % 60;

    if (hours > 0)
        return `${hours}h ${String(minutes).padStart(2, '0')}m`;
    if (minutes > 0)
        return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
    return `${seconds}s`;
}

export function formatTimeHM(epochSeconds) {
    const value = Number(epochSeconds);
    if (!Number.isFinite(value))
        return '--:--';
    const date = new Date(value * 1000);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function formatDateYMD(epochSeconds) {
    const value = Number(epochSeconds);
    if (!Number.isFinite(value))
        return '----------';
    const date = new Date(value * 1000);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function formatTimeRange(startTs, endTs) {
    return `${formatTimeHM(startTs)}–${formatTimeHM(endTs)}`;
}

export function pluralize(count, singular, plural = `${singular}s`) {
    return `${count} ${count === 1 ? singular : plural}`;
}

export function clampNumber(value, min, max) {
    return Math.min(max, Math.max(min, value));
}
