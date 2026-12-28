import { normalizeNumberOrNull } from "./normalize.js";

const EFFECT_SOURCES = new Set(["buff", "debuff", "item", "skill", "condition"]);

export function normalizeEffect(effect, index = 0) {
    if (!effect || typeof effect !== "object") return null;

    const name = String(effect.name ?? "").trim();
    if (!name) return null;

    const source = EFFECT_SOURCES.has(effect.source) ? effect.source : "buff";

    const stats = {};
    if (effect.stats && typeof effect.stats === "object" && !Array.isArray(effect.stats)) {
        for (const [statName, rawDelta] of Object.entries(effect.stats)) {
            const delta = Number(rawDelta);
            if (!String(statName).trim() || !Number.isFinite(delta)) continue;
            stats[statName] = delta;
        }
    }

    /* v3.1 C16: "3" / 2.5 used to become null (= PERMANENT) and "hours" /
       "minute" silently became turns. Time words map onto minutes. */
    const rawUnit = String(effect.unit ?? "turns").trim().toLowerCase();
    const unitScale = /^(m|min|mins|minute|minutes)$/.test(rawUnit) ? 1
        : /^(h|hr|hrs|hour|hours)$/.test(rawUnit) ? 60
        : /^(d|day|days)$/.test(rawUnit) ? 1440
        : null;
    const unit = unitScale ? "minutes" : "turns";
    const rawDuration = effect.duration === null || effect.duration === undefined || effect.duration === ""
        ? NaN
        : Number(effect.duration);
    const duration = Number.isFinite(rawDuration) && rawDuration >= 0
        ? Math.max(rawDuration > 0 ? 1 : 0, Math.round(rawDuration * (unitScale || 1)))
        : null;

    /* v3.2: "when it fires" is orthogonal to "when it ends".
       application:
         "continuous" — live delta while the effect is active (old default)
         "once"       — deltas applied once immediately (optional restore)
         "turn"/"minute" — the deltas RE-APPLY every assistant turn / every
                        elapsed game minute (cumulative drains like Hunger).
       Internally the repeating modes are stored as application "once" plus
       `repeating: "turns"|"minutes"` — the same shape materialized item
       effects already use, so the expiry pass covers both. */
    const rawApplication = String(effect.application ?? "").trim().toLowerCase();
    let application = "continuous";
    let repeating = null;

    if (rawApplication === "once") {
        application = "once";
    } else if (rawApplication === "turn" || rawApplication === "turns") {
        application = "once";
        repeating = "turns";
    } else if (rawApplication === "minute" || rawApplication === "minutes") {
        application = "once";
        repeating = "minutes";
    }

    if (!repeating && (effect.repeating === "turns" || effect.repeating === "minutes")) {
        application = "once";
        repeating = effect.repeating;
    }

    /* Time anchors are a TRISTATE: null = not anchored yet (the effect is
       declared before any clock exists), a number = anchored. `Number(null)`
       is 0, so the old check turned every missing anchor into minute 0 and
       minute effects expired the instant a clock appeared. */
    const anchor = value => {
        if (value === null || value === undefined || value === "") return null;
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    };

    const normalized = {
        id: String(effect.id ?? "").trim() || `${source}-${name}-${index}`,
        name,
        source,
        stats,
        unit,
        duration,
        startedAt: anchor(effect.startedAt),
        expiresAt: anchor(effect.expiresAt),
        description: String(effect.description ?? ""),
        application
    };

    if (repeating) normalized.repeating = repeating;

    if (normalized.application === "once") {
        normalized.restoreOnRemove = effect.restoreOnRemove !== false;

        if (effect.applied && typeof effect.applied === "object" && !Array.isArray(effect.applied)) {
            const applied = {};
            for (const [statName, rawValue] of Object.entries(effect.applied)) {
                const value = Number(rawValue);
                if (!String(statName).trim() || !Number.isFinite(value)) continue;
                applied[statName] = value;
            }
            normalized.applied = applied;
        }
    }

    /* Materialized effects of an equipped inventory item (mode once / per
       turn / per minute). They live in state.effects so the normal expiry
       pass, journal and swipe rollback cover them; itemName/itemEffectId
       tie them back to the item definition. */
    if (typeof effect.itemName === "string" && effect.itemName.trim()) {
        normalized.itemName = effect.itemName.trim();
    }
    if (typeof effect.itemEffectId === "string" && effect.itemEffectId.trim()) {
        normalized.itemEffectId = effect.itemEffectId.trim();
    }
    if (Number.isFinite(Number(effect.nextTickAt)) && effect.nextTickAt !== null && effect.nextTickAt !== "") {
        normalized.nextTickAt = Number(effect.nextTickAt);
    }

    /* B3 optional advanced fields — carried data only, no semantics. */
    if (Array.isArray(effect.tags)) {
        const tags = [...new Set(effect.tags.map(tag => String(tag).trim()).filter(Boolean))];

        if (tags.length) normalized.tags = tags;
    }

    if (effect.stack && typeof effect.stack === "object" && !Array.isArray(effect.stack)) {
        const mode = effect.stack.mode === "add" ? "add" : "refresh";
        const max = Number.isInteger(effect.stack.max) && effect.stack.max >= 2
            ? effect.stack.max
            : null;

        if (max !== null) {
            normalized.stack = {
                mode,
                max,
                count: Number.isInteger(effect.stack.count) && effect.stack.count >= 1
                    ? effect.stack.count
                    : 1
            };
        }
    }

    if (Number.isFinite(Number(effect.priority))) {
        normalized.priority = Number(effect.priority);
    }

    if (Array.isArray(effect.conditions)) {
        const conditions = effect.conditions.map(condition => String(condition).trim()).filter(Boolean);

        if (conditions.length) normalized.conditions = conditions;
    }

    return normalized;
}

export function normalizeEffects(effects) {
    if (!Array.isArray(effects)) return [];

    const result = [];
    const seenIds = new Set();

    for (let i = 0; i < effects.length; i++) {
        const normalized = normalizeEffect(effects[i], i);
        if (!normalized) continue;

        if (seenIds.has(normalized.id)) continue;
        seenIds.add(normalized.id);
        result.push(normalized);
    }

    return result;
}

/* Item effect definitions default to "passive" (the old behaviour: constant
   delta while equipped). Other modes are materialized into state.effects by
   the runtime sync so they get expiry/journal/rollback coverage. */
export function getItemEffectMode(rawEffect) {
    const mode = String(rawEffect?.mode ?? rawEffect?.application ?? "").trim().toLowerCase();
    if (mode === "once" || mode === "turn" || mode === "minute") return mode;
    return "passive";
}

/* Effects derived from equipped items (never stored in effects[]): only the
   passive/constant ones. Once / per-turn / per-minute item effects are
   materialized into state.effects instead. */
function getEquippedItemEffects(state) {
    const result = [];

    for (const item of state?.inventory || []) {
        if (!item?.equippable || !item?.equipped) continue;

        for (const rawEffect of item.effects || []) {
            if (getItemEffectMode(rawEffect) !== "passive") continue;

            const effect = normalizeEffect({
                ...rawEffect,
                name: String(rawEffect.name || item.name).trim() || item.name,
                source: "item",
                application: "continuous",
                duration: null
            }, result.length);

            if (effect) result.push(effect);
        }
    }

    return result;
}

export function getActiveEffects(state) {
    return [
        ...(Array.isArray(state?.effects) ? state.effects : []),
        ...getEquippedItemEffects(state)
    ];
}

export function getEffectDeltaForStat(state, statName) {
    let total = 0;

    for (const effect of getActiveEffects(state)) {
        /* One-time and repeating effects already changed the stat's
           current value (mod) — they are not an always-on delta. */
        if (effect.application === "once" || effect.repeating) continue;

        const rawDelta = Number(effect.stats?.[statName]);

        if (!Number.isFinite(rawDelta)) continue;

        /* B3 "add" stacking: the delta applies per stack count. */
        const stackCount = effect.stack?.mode === "add" && Number.isInteger(effect.stack.count)
            ? Math.max(1, effect.stack.count)
            : 1;

        total += rawDelta * stackCount;
    }

    return total;
}

/*
 * Effective value shown to the player and the model:
 *   eff = clamp(base + mod, [min,max]) + Σ active effect deltas.
 * Effects never write into base/mod and are not clamped into the range.
 */
export function getEffectiveStatValue(state, stat) {
    if (!stat || stat.type !== "number") {
        return stat ? stat.base : 0;
    }

    const base = Number(stat.base || 0);
    const mod = Number(stat.mod || 0);
    let eff = base + mod;

    const min = normalizeNumberOrNull(stat.min);
    const max = normalizeNumberOrNull(stat.max);

    if (!(min === 0 && max === 0)) {
        if (min !== null && eff < min) eff = min;
        if (max !== null && eff > max) eff = max;
    }

    return eff + getEffectDeltaForStat(state, stat.name || "");
}
