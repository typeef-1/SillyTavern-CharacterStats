import { CS_VI } from "../i18n-vi.js";
import { CS_RU } from "../i18n-ru.js";
import { escapeHtml } from "../text-utils.js";

/* =========================================================
   UI DICTIONARY (i18n)
   English source text is the KEY; the active language picks the
   translation from CS_RU / CS_VI. The language resolves through a
   settings accessor INJECTED by index.js (keeps this module free of
   extension-settings wiring) with the ST locale as the fallback.

   - csT(text, vars): translate + substitute {vars} (NOT escaped —
     escape at the HTML sink as usual).
   - csH(text, vars): csT for an HTML text / attribute sink — the
     WHOLE result (template + vars) is escaped, so pass vars RAW.
   - csToast: every toast goes through the dictionary.
========================================================= */

let settingsLanguage = null;

/* index.js wires the extension settings in: () => "en"|"vi"|"ru"|null */
export function setCsSettingsLanguage(fn) {
    settingsLanguage = typeof fn === "function" ? fn : null;
}

export function getCsLanguage() {
    try {
        const choice = settingsLanguage?.();
        if (choice === "en" || choice === "vi" || choice === "ru") return choice;
    } catch {
        /* settings unreadable — fall through to the ST locale */
    }

    try {
        const locale = String(
            globalThis.SillyTavern?.getContext?.()?.getCurrentLocale?.()
            || globalThis.navigator?.language
            || "en"
        ).toLowerCase();
        if (locale.startsWith("vi")) return "vi";
        if (locale.startsWith("ru")) return "ru";
        return "en";
    } catch {
        return "en";
    }
}

/* csT("No stats match \"{q}\".", { q }) — vars are substituted AFTER the
   lookup and are NOT escaped: escape at the HTML sink as usual. */
export function csT(text, vars = null) {
    const language = getCsLanguage();
    const dictionary = language === "ru" ? CS_RU : language === "vi" ? CS_VI : null;
    let result = dictionary && Object.prototype.hasOwnProperty.call(dictionary, text)
        ? dictionary[text]
        : text;

    if (vars) {
        for (const [name, value] of Object.entries(vars)) {
            result = result.replaceAll(`{${name}}`, () => String(value));
        }
    }

    return result;
}

/* csH(): csT() for an HTML text / attribute sink — the WHOLE result
   (template + vars) is escaped, so pass vars RAW. Keys whose English
   source contains markup or entities use csT() at the sink instead. */
export function csH(text, vars = null) {
    return escapeHtml(csT(text, vars));
}

/* v3.1: every toast goes through the dictionary (English text = key). */
export const csToast = Object.fromEntries(["success", "error", "warning", "info"].map(kind => [
    kind,
    (message, title, ...rest) => globalThis.toastr?.[kind]?.(
        typeof message === "string" ? csT(message) : message,
        typeof title === "string" ? csT(title) : title,
        ...rest
    )
]));
