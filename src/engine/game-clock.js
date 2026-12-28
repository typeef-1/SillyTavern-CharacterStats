/* =========================================================
   GAME CLOCK (minutes since epoch, anchored to <TIME> in chat)
   Pure clock logic — reading, formatting, calendar projection,
   config, prompt block. The pipeline side effects (clockTouchedThisRound
   flag and the time.changed event emission) live in index.js, which
   wraps applyGameTimeUpdate.
   The clock lives in chatMetadata.character_state_game_time.
   The clock is never auto-advanced — pause only freezes AI updates.
========================================================= */

/* --- Keys --- */
export const GAME_TIME_KEY = "character_state_game_time";
export const GAME_TIME_REGEX = /<TIME>\s*(\d+)\s*<\/TIME>/i;
export const GAME_TIME_REGEX_GLOBAL = /<TIME>\s*(\d+)\s*<\/TIME>/gi;

/* --- Calendar keys / defaults --- */
export const CALENDAR_CONFIG_KEY = "character_state_calendar_config";
export const CLOCK_PAUSED_KEY = "character_state_clock_paused";

const CALENDAR_DEFAULTS = Object.freeze({
    dayLengthMinutes: 1440,
    startHour: 0,
    daysPerSeason: 0,
    seasonNames: []
});

/* --- Context accessor (free var would also work; be explicit) --- */
function defaultContext() {
    return globalThis.SillyTavern?.getContext?.();
}

/* --- Read the current game time --- */
export function getGameTime(context = defaultContext()) {
    const value = context?.chatMetadata?.[GAME_TIME_KEY];

    if (!value || typeof value !== "object" ||
        !Number.isInteger(value.minutes) || value.minutes < 0) {
        return null;
    }

    return {
        minutes: value.minutes,
        updatedAtMessage: typeof value.updatedAtMessage === "number" ? value.updatedAtMessage : -1,
        stale: Boolean(value.stale),
        lastSource: value.lastSource === "manual" ? "manual" : "ai"
    };
}

/* --- Format a minute count (UI-ish, "3h 5m" / "5m") --- */
export function formatGameTime(minutes) {
    const total = Number.isInteger(minutes) && minutes >= 0 ? minutes : 0;
    const hours = Math.floor(total / 60);
    const rest = total % 60;

    return hours > 0 ? `${hours}h ${rest}m` : `${rest}m`;
}

/* --- Apply a game-time value (validation + write only).
   The caller (index.js) adds the clockTouchedThisRound flag update
   and the time.changed event emission, so those stay in the pipeline.
   Returns { changed, reason }. */
export function applyGameTimeUpdate(context, minutes, source = "ai", messageIndex = -1) {
    if (!context?.chatMetadata) {
        return { changed: false, reason: "no chat metadata" };
    }

    if (!Number.isInteger(minutes) || minutes < 0) {
        return { changed: false, reason: `game time must be a non-negative integer (got ${minutes})` };
    }

    const current = getGameTime(context);

    /* Player-controlled pause freezes AI updates only (manual edits and
       semantic tool ops still work — the player is in charge). Repeating
       the current value is exactly what the paused prompt asks for — a
       no-op, not an error notice every turn (v3.1 C13). */
    if (source !== "manual" && Boolean(context.chatMetadata[CLOCK_PAUSED_KEY])) {
        if (current && minutes === current.minutes) return { changed: false, reason: null };
        return { changed: false, reason: "the game clock is paused by the player" };
    }

    if (source !== "manual" && current && minutes < current.minutes) {
        return { changed: false, reason: `game time cannot move backwards (current ${current.minutes}, got ${minutes})` };
    }

    context.chatMetadata[GAME_TIME_KEY] = {
        minutes,
        updatedAtMessage: messageIndex,
        stale: false,
        lastSource: source
    };

    return { changed: true, reason: null };
}

/* --- Mark the stored game time as stale (chat metadata went away) --- */
export function markGameTimeStale(context) {
    if (!context?.chatMetadata) return false;

    const value = context.chatMetadata[GAME_TIME_KEY];
    if (!value || typeof value !== "object" || value.stale) return false;

    value.stale = true;
    return true;
}

/* ---- AI-facing prompt block --------------------------------------- */

/* layout: "classic" (one block) | "stable" (v3.3.0: rules only) |
   "live" (v3.3.0: current time, calendar, pause — no tags) */
export function renderGameTimePromptBlock(context, layout = "classic") {
    const clock = getGameTime(context);
    const minutes = clock?.minutes ?? 0;
    const paused = Boolean(context?.chatMetadata?.[CLOCK_PAUSED_KEY]);

    const calendarLine = `Calendar: ${formatGameCalendar(context)}${paused ? " (PAUSED by the player — do not emit a different time)" : ""}`;
    const pausedLine = paused
        ? "The game clock is PAUSED by the player: keep the current time (do not advance it) until the player unpauses."
        : "";

    const ruleLines = [
        "At the end of EVERY response, append exactly one <TIME>NNN</TIME> block with the new game time in minutes (a non-negative integer).",
        "Advance the time based on what happened in the story this turn (travel, rest, actions, conversations).",
        "Never move the time backwards. Small increments for short scenes, larger ones for travel or long tasks.",
        "If this turn advances the story time by nothing at all, repeat the current value."
    ];
    const valueLines = [
        `Current game time: ${formatGameTime(minutes)} (${minutes} minutes since the story started).`,
        calendarLine,
        pausedLine
    ].filter(Boolean);

    if (layout === "stable") {
        return ["<GAME_TIME>", "The current game time and calendar are in the <CHARACTER_STATE_LIVE> block.", ...ruleLines, "</GAME_TIME>"].join("\n");
    }

    if (layout === "live") return valueLines.join("\n");

    return [
        "<GAME_TIME>",
        `Current game time: ${formatGameTime(minutes)} (${minutes} minutes since the story started).`,
        calendarLine,
        "At the end of EVERY response, append exactly one <TIME>NNN</TIME> block with the new game time in minutes (a non-negative integer).",
        "Advance the time based on what happened in the story this turn (travel, rest, actions, conversations).",
        "Never move the time backwards. Small increments for short scenes, larger ones for travel or long tasks.",
        "If this turn advances the story time by nothing at all, repeat the current value.",
        pausedLine,
        "</GAME_TIME>"
    ].filter(Boolean).join("\n");
}

/* =========================================================
   ADVANCED GAME CLOCK (C3 — calendar projection + pause + semantic
   time operations). Everything derives GENERICALLY from minutes and
   a user-overridable config; no story semantics are invented. The
   clock is never auto-advanced — pause only freezes AI updates.
========================================================= */

/* --- Calendar config --- */
export function getCalendarConfig(context = defaultContext()) {
    const raw = context?.chatMetadata?.[CALENDAR_CONFIG_KEY];

    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ...CALENDAR_DEFAULTS };
    }

    return {
        dayLengthMinutes: Number.isInteger(raw.dayLengthMinutes) && raw.dayLengthMinutes >= 60
            ? raw.dayLengthMinutes
            : CALENDAR_DEFAULTS.dayLengthMinutes,
        startHour: Number.isInteger(raw.startHour) && raw.startHour >= 0 && raw.startHour <= 23
            ? raw.startHour
            : CALENDAR_DEFAULTS.startHour,
        daysPerSeason: Number.isInteger(raw.daysPerSeason) && raw.daysPerSeason >= 1
            ? raw.daysPerSeason
            : CALENDAR_DEFAULTS.daysPerSeason,
        seasonNames: Array.isArray(raw.seasonNames) && raw.seasonNames.length && raw.seasonNames.every(name => typeof name === "string")
            ? [...raw.seasonNames]
            : [...CALENDAR_DEFAULTS.seasonNames]
    };
}

export function setCalendarConfig(context, patch) {
    if (!context?.chatMetadata) return { ok: false, reason: "no chat metadata" };

    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        return { ok: false, reason: "config patch must be an object" };
    }

    const current = getCalendarConfig(context);

    if (patch.dayLengthMinutes !== undefined) {
        const value = Number(patch.dayLengthMinutes);

        if (!Number.isInteger(value) || value < 60) {
            return { ok: false, reason: "dayLengthMinutes must be an integer >= 60" };
        }
        current.dayLengthMinutes = value;
    }

    if (patch.startHour !== undefined) {
        const value = Number(patch.startHour);

        if (!Number.isInteger(value) || value < 0 || value > 23) {
            return { ok: false, reason: "startHour must be an integer 0-23" };
        }
        current.startHour = value;
    }

    if (patch.daysPerSeason !== undefined) {
        const value = Number(patch.daysPerSeason);

        if (!Number.isInteger(value) || value < 0) {
            return { ok: false, reason: "daysPerSeason must be a non-negative integer (0 = no seasons)" };
        }
        current.daysPerSeason = value;
    }

    if (patch.seasonNames !== undefined) {
        if (!Array.isArray(patch.seasonNames) || !patch.seasonNames.every(name => typeof name === "string" && name.trim())) {
            return { ok: false, reason: "seasonNames must be an array of non-empty strings" };
        }
        current.seasonNames = patch.seasonNames.map(name => name.trim());
    }

    context.chatMetadata[CALENDAR_CONFIG_KEY] = current;

    return { ok: true, config: current };
}

/*
 * Calendar projection over the raw clock: { day, timeOfDay "HH:MM",
 * season? }. Day N starts at startHour; seasons cycle every
 * daysPerSeason days when the user configured season names.
 */
export function getGameCalendar(context = defaultContext()) {
    const clock = getGameTime(context);
    const config = getCalendarConfig(context);

    const minutes = clock?.minutes ?? 0;
    const dayLength = config.dayLengthMinutes;

    /* Day boundary at startHour (00:00 by default). Day numbering never
       drops below 1 (minutes before the first wake-up still count as Day 1). */
    const day = Math.max(1, Math.floor((minutes - config.startHour * 60) / dayLength) + 1);

    /* In-day clock is a PROJECTION too: position within the configured day
       (from startHour), mapped to 24 fictional hours. The old `minutes % 1440`
       hardcoded the wall clock — with dayLengthMinutes=720 or a non-zero
       startHour the displayed HH:MM disagreed with the day computation
       (and with minutesUntilNextDayStart, which already used config). */
    const dayPosition = (((minutes - config.startHour * 60) % dayLength) + dayLength) % dayLength;
    /* v3.1 review F2: integer math — (13/1440)*1440 is 12.999…, which
       displayed 00:12 for minute 13 (and the editor saved it back). */
    const dayClock = Math.floor((dayPosition * 24 * 60) / dayLength);
    const hours = Math.floor(dayClock / 60);
    const rest = dayClock % 60;
    const timeOfDay = `${String(hours).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;

    let season = null;

    if (config.daysPerSeason >= 1 && config.seasonNames.length) {
        const seasonIndex = Math.floor((day - 1) / config.daysPerSeason) % config.seasonNames.length;
        season = config.seasonNames[seasonIndex];
    }

    return {
        minutes,
        day,
        timeOfDay,
        season,
        paused: Boolean(context.chatMetadata?.[CLOCK_PAUSED_KEY])
    };
}

export function formatGameCalendar(context) {
    const calendar = getGameCalendar(context);

    const parts = [`Day ${calendar.day}`, calendar.timeOfDay];

    if (calendar.season) parts.push(calendar.season);

    return parts.join(", ");
}

/* --- Pause control --- */
export function setTimePaused(context, paused) {
    if (!context?.chatMetadata) return { ok: false, reason: "no chat metadata" };

    const next = Boolean(paused);

    if (next === Boolean(context.chatMetadata[CLOCK_PAUSED_KEY])) {
        return { ok: true, changed: false, paused: next };
    }

    context.chatMetadata[CLOCK_PAUSED_KEY] = next;

    return { ok: true, changed: true, paused: next };
}

/* Minutes until the NEXT startHour wake-up (for the sleep operation). */
export function minutesUntilNextDayStart(context = defaultContext()) {
    const config = getCalendarConfig(context);
    const clock = getGameTime(context);
    const minutes = clock?.minutes ?? 0;
    const dayLength = config.dayLengthMinutes;

    const sinceStart = ((minutes - config.startHour * 60) % dayLength + dayLength) % dayLength;

    return dayLength - sinceStart;
}
