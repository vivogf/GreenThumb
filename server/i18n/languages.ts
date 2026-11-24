/** App languages the server accepts for push, diagnosis and identify (architecture §7). Wire codes are BCP-47. */
export const SUPPORTED_LANGUAGES = [
  "en", "ru", "es", "pt-BR", "de", "fr", "it", "tr", "pl", "uk", "id", "ja", "ko", "zh-Hans", "hi", "ar",
] as const;
export type AppLanguage = (typeof SUPPORTED_LANGUAGES)[number];

const BY_LOWER = new Map<string, AppLanguage>(SUPPORTED_LANGUAGES.map((code) => [code.toLowerCase(), code]));
// Android below API 35 reports Indonesian with the legacy code "in".
BY_LOWER.set("in", "id");

/** The canonical code for a known language (case and "_" vs "-" ignored), else null. */
export function canonicalLanguage(value: unknown): AppLanguage | null {
  if (typeof value !== "string" || value.length > 16) return null;
  return BY_LOWER.get(value.trim().replace(/_/g, "-").toLowerCase()) ?? null;
}

/** A present language value: a known code as canonical, anything else en. */
export function languageOrEnglish(value: unknown): AppLanguage {
  return canonicalLanguage(value) ?? "en";
}

/**
 * Push subscribe language. A request without the field keeps the pre-16-language default ru so old clients
 * behave as before; a present but unknown value is stored as en.
 */
export function subscribeLanguage(value: unknown): AppLanguage {
  if (value === undefined || value === null) return "ru";
  return languageOrEnglish(value);
}
