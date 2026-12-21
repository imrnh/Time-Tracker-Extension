// Run with: TZ=UTC gjs -m tests/extension/test_helpers.js
import {
    DEFAULT_REPO_NAME,
    formatClock,
    formatDateYMD,
    formatDuration,
    formatTimeHM,
    formatTimeRange,
} from '../../extension/lib/format.js';
import {
    earlierDefault,
    epochFromLocalFields,
    isFutureEpoch,
    nowLocalParts,
    parseDateYMD,
    parseDurationMinutes,
    parseTimeHM,
    splitLocalEpoch,
    toLocalEpoch,
    todayLocalYMD,
} from '../../extension/lib/datetime.js';

let failed = 0;
let passed = 0;

function eq(actual, expected, name) {
    if (actual === expected) {
        passed++;
    } else {
        failed++;
        printerr(`FAIL ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
}

function deep(actual, expected, name) {
    eq(JSON.stringify(actual), JSON.stringify(expected), name);
}

// Top bar clock never rolls minutes into hours.
eq(formatClock(0), '00:00', 'clock zero');
eq(formatClock(59), '00:59', 'clock 59s');
eq(formatClock(60), '01:00', 'clock 1m');
eq(formatClock(75 * 60 + 4), '75:04', 'clock 75 minutes');
eq(formatClock(125 * 60 + 9), '125:09', 'clock 125 minutes');
eq(formatClock(-20), '00:00', 'clock negative');
eq(formatClock(Number.NaN), '00:00', 'clock NaN');

eq(formatDuration(0), '0s', 'duration zero');
eq(formatDuration(59), '59s', 'duration seconds');
eq(formatDuration(60), '1m 00s', 'duration minute');
eq(formatDuration(125), '2m 05s', 'duration minutes seconds');
eq(formatDuration(3600), '1h 00m', 'duration hour');
eq(formatDuration(5400), '1h 30m', 'duration 90m');
eq(formatDuration(3725), '1h 02m', 'duration 1h 2m');

// Date/time helpers run under TZ=UTC for deterministic local results.
eq(formatDateYMD(0), '1970-01-01', 'date epoch');
eq(formatTimeHM(0), '00:00', 'time epoch');
eq(formatTimeRange(0, 3660), '00:00–01:01', 'time range');

eq(JSON.stringify(parseDateYMD('2026-12-20')), JSON.stringify({year: 2026, month: 12, day: 20}), 'parse date');
eq(parseDateYMD('2026-02-29'), null, 'reject non-leap Feb 29');
eq(JSON.stringify(parseDateYMD('2024-02-29')), JSON.stringify({year: 2024, month: 2, day: 29}), 'accept leap Feb 29');
eq(parseDateYMD('2026-2-9'), null, 'reject short date');
eq(parseDateYMD('2026-13-01'), null, 'reject bad month');
eq(parseDateYMD('not a date'), null, 'reject garbage date');

eq(JSON.stringify(parseTimeHM('09:05')), JSON.stringify({hour: 9, minute: 5}), 'parse time');
eq(JSON.stringify(parseTimeHM('9:05')), JSON.stringify({hour: 9, minute: 5}), 'parse one digit hour');
eq(parseTimeHM('24:00'), null, 'reject 24:00');
eq(parseTimeHM('12:60'), null, 'reject 12:60');
eq(parseTimeHM('12:5'), null, 'reject short minute');

eq(epochFromLocalFields('2026-12-20', '12:30'), Date.UTC(2026, 11, 20, 12, 30) / 1000, 'local fields to epoch');
eq(epochFromLocalFields('2026-12-20', '25:00'), null, 'invalid fields to epoch');

eq(todayLocalYMD(Date.UTC(2026, 11, 20, 23, 59)), '2026-12-20', 'today ymd');
deep(nowLocalParts(Date.UTC(2026, 0, 2, 3, 4)), {date: '2026-01-02', time: '03:04'}, 'now local parts');
deep(splitLocalEpoch(Date.UTC(2026, 11, 20, 8, 7) / 1000), {date: '2026-12-20', time: '08:07'}, 'split epoch');
deep(earlierDefault(Date.UTC(2026, 11, 20, 0, 5)), {date: '2026-12-19', time: '23:50'}, 'earlier default crosses midnight');
deep(earlierDefault(Date.UTC(2026, 11, 20, 10, 30)), {date: '2026-12-20', time: '10:15'}, 'earlier default same day');

eq(parseDurationMinutes('90'), 5400, 'duration minutes integer');
eq(parseDurationMinutes('1.5'), 90, 'duration minutes decimal');
eq(parseDurationMinutes('0'), null, 'reject zero duration');
eq(parseDurationMinutes('-5'), null, 'reject negative duration');
eq(parseDurationMinutes('abc'), null, 'reject garbage duration');
eq(parseDurationMinutes('525601'), null, 'reject too large duration');

eq(isFutureEpoch(200, 100, 2), true, 'future epoch');
eq(isFutureEpoch(102, 100, 2), false, 'future epoch slack');
eq(isFutureEpoch(90, 100, 2), false, 'past epoch');
eq(toLocalEpoch(null, {hour: 1, minute: 0}), null, 'missing date parts');

eq(DEFAULT_REPO_NAME, 'gnome-time-tracker-data', 'default repo name');

if (failed > 0) {
    printerr(`${failed} failed, ${passed} passed`);
    imports.system.exit(1);
}
print(`extension helper tests: ${passed} passed`);
