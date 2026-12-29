/* =========================================================
   EFFECTS ENGINE
   Tick / apply / expiry of character-state effects:
   - applyDeltaToStatMod: writes a delta into a stat's current
     value (mod), returns the actually applied change
   - applyEffectDeltaOnce / revertOnceEffect: one-time and repeat
     deltas go into mod; removal restores
   - addEffectToState / addEffectToStateCore: register an effect
     (normalize, dedupe, stack, anchoring, first application)
   - removeEffectFromState / findEffectTarget: lookup/remove
   - runEffectExpiry: per-turn / per-minute ticking and duration
     expiry for every character state
   Cross-module dependencies (reportOperationRejection,
   journalEffectsBefore, recordStatHistory) are injected via
   setEffectEngineHooks from index.js.
   freshToolEffectIds marks effects added by a NATIVE tool during
   the current generation (they must not be ticked by the reply
   they belong to).
========================================================= */

import { normalizeEffect } from "../effects.js";
import { getGameTime } from "./game-clock.js";
import { normalizeNumberOrNull } from "../normalize.js";

let reportOperationRejection = null;
let journalEffectsBefore = null;
let recordStatHistory = null;

export const freshToolEffectIds = new Set();

function defaultContext() {
    return globalThis.SillyTavern?.getContext?.();
}

export function setEffectEngineHooks(hooks) {
    if (hooks && hooks.reportOperationRejection) reportOperationRejection = hooks.reportOperationRejection;
    if (hooks && hooks.journalEffectsBefore) journalEffectsBefore = hooks.journalEffectsBefore;
    if (hooks && hooks.recordStatHistory) recordStatHistory = hooks.recordStatHistory;
}
/* v3.1 C2: remember effects a NATIVE tool adds (or refreshes) during the
   generation — the reply's expiry pass must not tick them. */
export function addEffectToState(state, effect, context = defaultContext(), journal = null) {
    const added = addEffectToStateCore(state, effect, context);
    if (added?.id && journal?.tool) freshToolEffectIds.add(added.id);
    return added;
}

/* Apply one delta to a number stat's CURRENT value. The Base is the
   author's untouched default; the visible value is eff = clamp(base+mod),
   so once/repeating effect deltas go into Mod. Returns the change that
   actually happened (used for restore-on-remove). */
export function applyDeltaToStatMod(state, statName, rawDelta) {
    const stat = state?.stats?.[statName];
    if (!stat || stat.type !== "number") return 0;

    const delta = Number(rawDelta);
    if (!Number.isFinite(delta) || delta === 0) return 0;

    const min = normalizeNumberOrNull(stat.min);
    const max = normalizeNumberOrNull(stat.max);
    /* 0/0 = the "unlimited" convention (no clamping). */
    const unlimited = min !== null && max !== null && min === 0 && max === 0;
    const clampEff = value => {
        if (unlimited) return value;
        if (min !== null && value < min) return min;
        if (max !== null && value > max) return max;
        return value;
    };

    const base = Number(stat.base || 0);
    const oldEff = clampEff(base + Number(stat.mod || 0));
    const newEff = clampEff(oldEff + delta);

    stat.mod = newEff - base;
    return newEff - oldEff;
}

/* One-time effects (and every repeat of a per-turn / per-minute effect)
   write their deltas into the current value once; `effect.applied` remembers
   the real amounts so removal can restore them when restoreOnRemove is on. */
export function applyEffectDeltaOnce(state, effect) {
    if (!effect || effect.application !== "once" || !effect.stats) return;

    const stackCount = effect.stack?.mode === "add" && Number.isInteger(effect.stack.count)
        ? Math.max(1, effect.stack.count)
        : 1;

    if (!effect.applied || typeof effect.applied !== "object") effect.applied = {};

    for (const [statName, rawDelta] of Object.entries(effect.stats)) {
        const actual = applyDeltaToStatMod(state, statName, Number(rawDelta) * stackCount);
        if (actual !== 0) {
            effect.applied[statName] = Number(effect.applied[statName] || 0) + actual;
        }
    }
}

export function revertOnceEffect(state, effect, { force = false } = {}) {
    if (!effect || effect.application !== "once") return;
    if (effect.restoreOnRemove === false && !force) return;

    const applied = effect.applied && typeof effect.applied === "object" ? effect.applied : null;
    if (!applied) return;

    for (const [statName, rawDelta] of Object.entries(applied)) {
        const value = Number(rawDelta);
        if (!Number.isFinite(value) || value === 0) continue;
        applyDeltaToStatMod(state, statName, -value);
    }

    effect.applied = {};
}

function addEffectToStateCore(state, effect, context = defaultContext()) {
    const normalized = normalizeEffect(effect, state.effects.length);
    if (!normalized) return null;

    const existingIndex = state.effects.findIndex(
        existing => existing.id === normalized.id || existing.name === normalized.name
    );

    if (existingIndex >= 0) {
        const existing = state.effects[existingIndex];

        /* Re-adding a one-time effect by name refreshes its definition but
           must not apply its deltas a second time. */
        if (existing.application === "once" && normalized.application === "once") {
            const applied = structuredClone(existing.applied || {});
            Object.assign(existing, normalized, { applied });
            return existing;
        }

        /* B3 stacking: "add" mode accumulates a count (capped at stack.max)
           so stat deltas apply per stack; "refresh" mode resets the timer.
           Without a stack config: same-name effect refreshes (old rule). */
        if (normalized.application !== "once" && existing.application !== "once" &&
            (normalized.stack?.mode === "add" || existing.stack?.mode === "add")) {
            const config = normalized.stack || existing.stack;
            const incomingCount = normalized.stack?.count ?? 1;
            const nextCount = Math.min(
                config.max,
                (existing.stack?.count ?? 1) + incomingCount
            );

            existing.stack = {
                mode: "add",
                max: config.max,
                count: nextCount
            };

            /* Refresh the duration with the newest declaration. */
            existing.duration = normalized.duration;
            existing.unit = normalized.unit;
            existing.startedAt = null;
            existing.expiresAt = null;

            if (normalized.duration !== null) {
                if (existing.unit === "turns") {
                    existing.startedAt = Number(context.chat?.length ?? 0);
                    existing.expiresAt = Number(existing.startedAt) + existing.duration;
                } else {
                    const clock = getGameTime(context);
                    existing.startedAt = clock?.minutes ?? null;
                    existing.expiresAt = clock
                        ? clock.minutes + existing.duration
                        : null;
                }
            }

            existing.source = normalized.source;
            existing.stats = normalized.stats;
            if (normalized.tags) existing.tags = normalized.tags;
            if (Number.isFinite(normalized.priority)) existing.priority = normalized.priority;
            if (normalized.description) existing.description = normalized.description;

            return existing;
        }

        /* Replacing an existing one-time effect gives its applied deltas
           back first (when restoreOnRemove allows), then the new definition
           starts from a clean slate. */
        if (existing.application === "once") revertOnceEffect(state, existing);

        state.effects[existingIndex] = normalized;
    } else {
        state.effects.push(normalized);
    }

    if (normalized.duration !== null) {
        if (normalized.unit === "turns") {
            normalized.startedAt = normalized.startedAt ?? Number(context.chat?.length ?? 0);
            normalized.expiresAt = Number(normalized.startedAt) + normalized.duration;
        } else {
            const clock = getGameTime(context);
            normalized.startedAt = normalized.startedAt ?? (clock?.minutes ?? null);
            normalized.expiresAt = clock
                ? clock.minutes + normalized.duration
                : normalized.expiresAt ?? null;
        }
    }

    /* Anchor a per-minute repeating effect to the clock it was born under
       (a stale clock defers anchoring to the first fresh reading). */
    if (normalized.repeating === "minutes" && !Number.isFinite(normalized.nextTickAt)) {
        const clock = getGameTime(context);
        if (clock && !clock.stale) normalized.nextTickAt = clock.minutes;
    }

    /* A repeating effect fires on its OWN schedule (next turn / next game
       minute) — creation itself applies nothing, same rule as materialized
       item effects. */
    if (normalized.application === "once" && !normalized.repeating) applyEffectDeltaOnce(state, normalized);

    return normalized;
}

export function removeEffectFromState(state, target) {
    const needle =
        typeof target === "string"
            ? target.trim()
            : String(target?.id ?? target?.name ?? "").trim();

    if (!needle) {
        reportOperationRejection("effect remove skipped: missing or empty target");
        return false;
    }

    const before = state.effects.length;

    /* One-time effects optionally restore the stats they changed. */
    for (const effect of state.effects) {
        if (effect.id !== needle && effect.name !== needle) continue;
        if (effect.application === "once") revertOnceEffect(state, effect);
    }

    state.effects = state.effects.filter(effect =>
        effect.id !== needle && effect.name !== needle
    );

    const removed = state.effects.length !== before;

    if (!removed) {
        reportOperationRejection(`effect remove skipped: no effect matched "${needle}"`);
    }

    return removed;
}

export function findEffectTarget(state, target) {
    if (typeof target === "string") {
        const needle = target.trim();
        return state.effects.find(effect => effect.id === needle || effect.name === needle) || null;
    }

    if (!target || typeof target !== "object") return null;

    const id = String(target.id ?? "").trim();
    const name = String(target.name ?? "").trim();

    if (id) {
        return state.effects.find(effect => effect.id === id) || null;
    }

    if (name) {
        return state.effects.find(effect => effect.name === name) || null;
    }

    return null;
}

/*
 * Run after every assistant message. Turn-based effects tick down one
 * turn; minute-based effects expire against the Game Clock (frozen while
 * the clock is stale). Returns the list of expired effects as
 * { entityKey, effect } so callers can audit/announce them.
 */
/* v3.1: effects a NATIVE tool added during this generation (tools run before
   MESSAGE_RECEIVED) must not be ticked by the reply they belong to (C2).
   Cleared after the first expiry pass of every turn and on chat change. */

/* `turns: false` = minutes-only pass (re-check after the clock moved inside
   the same message): turn effects are ticked exactly once per message.
   `dirty` = optional { value } collector: set to true when a repeating
   item effect changed a stat Base (the caller must save). */
export function runEffectExpiry(context, messageIndex, { turns = true, dirty = null } = {}) {
    const states = context?.chatMetadata?.character_states;
    if (!states || typeof states !== "object" || Array.isArray(states)) {
        return [];
    }

    const clock = getGameTime(context);
    const expired = [];

    for (const [entityKey, rawState] of Object.entries(states)) {
        if (!rawState || typeof rawState !== "object") continue;
        if (!Array.isArray(rawState.effects) || !rawState.effects.length) continue;

        let tickedThisEntity = false;

        /* v3.1.1 K5: the tick belongs to the message being processed —
           journal the entity before the first change so a swipe /
           regenerate / delete of that message restores the durations
           (each re-roll used to tick again; expired effects never came
           back). No-op outside a message pipeline (manual clock edits). */
        let journaled = false;
        const touch = () => {
            if (journaled) return;
            journaled = true;
            journalEffectsBefore(entityKey, rawState);
        };

        const kept = [];

        for (const effect of rawState.effects) {
            /* Repeating effects (application "turn"/"minute" — regular
               effects or materialized from an equipped item): fire their
               deltas once per assistant turn / per elapsed game minute,
               cumulative, remembered in `applied`. Ticking is independent
               from the duration check below — a repeating effect may still
               carry a duration (empty = repeats until removed). */
            if (effect.repeating === "turns" || effect.repeating === "minutes") {
                if (effect.repeating === "turns") {
                    if (turns && !freshToolEffectIds.has(effect.id)) {
                        touch();
                        applyEffectDeltaOnce(rawState, effect);
                        tickedThisEntity = true;
                        if (dirty) dirty.value = true;
                    }
                } else if (!clock) {
                    /* no clock yet: nothing to tick against */
                } else if (!Number.isFinite(effect.nextTickAt)) {
                    /* anchor to the next FRESH clock reading only — a
                       stale value is a guess (same rule as expiry) */
                    if (!clock.stale) {
                        touch();
                        effect.nextTickAt = clock.minutes;
                    }
                } else if (clock.minutes >= effect.nextTickAt) {
                    touch();
                    const elapsed = clock.minutes - effect.nextTickAt;

                    if (elapsed > 0) {
                        const stepwise = Math.min(elapsed, 10000);
                        tickedThisEntity = true;
                        if (dirty) dirty.value = true;

                        for (let tick = 0; tick < stepwise; tick++) {
                            applyEffectDeltaOnce(rawState, effect);
                        }

                        if (elapsed > stepwise) {
                            const stackCount = effect.stack?.mode === "add" && Number.isInteger(effect.stack.count)
                                ? Math.max(1, effect.stack.count)
                                : 1;
                            if (!effect.applied || typeof effect.applied !== "object") effect.applied = {};

                            for (const [statName, rawDelta] of Object.entries(effect.stats || {})) {
                                const actual = applyDeltaToStatMod(
                                    rawState,
                                    statName,
                                    Number(rawDelta) * stackCount * (elapsed - stepwise)
                                );
                                if (actual !== 0) {
                                    effect.applied[statName] = Number(effect.applied[statName] || 0) + actual;
                                }
                            }
                        }

                        effect.nextTickAt += elapsed;
                    }
                }
                /* fall through to the shared duration expiry */
            }

            if (effect.duration === null) {
                kept.push(effect);
                continue;
            }

            if (effect.unit === "turns") {
                if (!turns || freshToolEffectIds.has(effect.id)) {
                    kept.push(effect);
                    continue;
                }

                touch();
                effect.duration -= 1;
                if (effect.duration > 0) {
                    kept.push(effect);
                } else {
                    if (effect.application === "once") revertOnceEffect(rawState, effect);
                    expired.push({ entityKey, effect });
                }
                continue;
            }

            /* minutes */
            if (!clock) {
                kept.push(effect);
                continue;
            }

            /* Unanchored effect (declared before any clock): anchor it to
               the next FRESH clock reading only — a stale clock value is a
               guess, and the effect must get its full story-time duration
               from a time the model actually reported. */
            if (!Number.isFinite(effect.expiresAt)) {
                if (clock.stale) {
                    kept.push(effect);
                    continue;
                }

                touch();
                effect.startedAt = clock.minutes;
                effect.expiresAt = clock.minutes + effect.duration;
                kept.push(effect);
                continue;
            }

            /* ANCHORED effect: a stale clock freezes ADVANCEMENT but must
               not create immortal effects — an expiresAt that the last
               known story time has already passed is still expired,
               otherwise the sheet fills with "0 left" zombies that never
               clear (the model stopped emitting <TIME> and the clock went
               stale right after the expiry point). */
            if (clock.minutes >= effect.expiresAt) {
                touch();
                if (effect.application === "once") revertOnceEffect(rawState, effect);
                expired.push({ entityKey, effect });
            } else {
                kept.push(effect);
            }
        }

        rawState.effects = kept;

        /* Repeating item effects changed Base without expiring: give the
           stat history its point for this turn. */
        if (tickedThisEntity) {
            recordStatHistory(context, entityKey, rawState);
        }
    }

    return expired;
}
