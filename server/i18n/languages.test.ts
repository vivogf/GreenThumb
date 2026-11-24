import { test } from "node:test";
import assert from "node:assert/strict";
import { languageOrEnglish, SUPPORTED_LANGUAGES, subscribeLanguage } from "./languages";

const SIXTEEN = ["en", "ru", "es", "pt-BR", "de", "fr", "it", "tr", "pl", "uk", "id", "ja", "ko", "zh-Hans", "hi", "ar"];
const UNKNOWN: unknown[] = ["sv", "xx-YY", "x".repeat(200), 42, "", "zh", "pt", true, {}, []];

test("the supported list is exactly the 16 app languages", () => {
  assert.deepEqual([...SUPPORTED_LANGUAGES], SIXTEEN);
});

test("each of the 16 codes is kept as sent", () => {
  for (const code of SIXTEEN) {
    assert.equal(languageOrEnglish(code), code);
    assert.equal(subscribeLanguage(code), code);
  }
});

test("case and underscore variants and the legacy Android 'in' map to the canonical code", () => {
  assert.equal(languageOrEnglish("pt-br"), "pt-BR");
  assert.equal(languageOrEnglish("pt_BR"), "pt-BR");
  assert.equal(languageOrEnglish("ZH-HANS"), "zh-Hans");
  assert.equal(languageOrEnglish("RU"), "ru");
  assert.equal(languageOrEnglish("in"), "id");
});

test("a present but unknown value falls back to en", () => {
  for (const value of UNKNOWN) {
    assert.equal(languageOrEnglish(value), "en", JSON.stringify(value));
    assert.equal(subscribeLanguage(value), "en", JSON.stringify(value));
  }
});

test("subscribe: a missing language keeps the old default ru", () => {
  assert.equal(subscribeLanguage(undefined), "ru");
  assert.equal(subscribeLanguage(null), "ru");
});
