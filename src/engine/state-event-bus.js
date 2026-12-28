/* =========================================================
   EVENT BUS (MINIMAL SEED — formalized by A3)
   The core never calls UI/presentation directly; it only mutates
   state and emits structured results here. Subscribers must never
   mutate state from inside a handler (read-only projection rule).
========================================================= */

/* Event vocabulary (A3). Subscribers are read-only projections — they
   must never mutate runtime state from a handler. */
export const STATE_EVENTS = Object.freeze([
    "state.updated",
    "state.created",
    "state.deleted",
    "effect.added",
    "effect.expired",
    "effect.removed",
    "entity.created",
    "entity.updated",
    "entity.removed",
    "time.changed",
    "snapshot.created",
    "snapshot.restored",
    "trigger.fired"
]);

export function createEventBus() {
    const listeners = new Map();

    function on(event, handler) {
        if (typeof handler !== "function") return () => {};

        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(handler);

        return () => off(event, handler);
    }

    function off(event, handler) {
        listeners.get(event)?.delete(handler);
    }

    function emit(event, payload) {
        const set = listeners.get(event);
        if (!set || !set.size) return;

        for (const handler of [...set]) {
            try {
                handler(payload);
            } catch (error) {
                console.warn(
                    `[Character State] Event handler failed for "${event}":`,
                    error
                );
            }
        }
    }

    return { on, off, emit, eventNames: () => [...STATE_EVENTS] };
}

/* The one shared instance (ESM keeps it a true singleton). */
export const stateEventBus = createEventBus();
