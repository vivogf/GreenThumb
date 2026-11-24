import { test } from "node:test";
import assert from "node:assert/strict";
import { notifTitle, plantCountText, PUSH_TEXTS } from "./text";

const RU: Array<[number, string]> = [
  [1, "1 растение ждёт"],
  [2, "2 растения ждут"],
  [4, "4 растения ждут"],
  [5, "5 растений ждут"],
  [11, "11 растений ждут"],
  [12, "12 растений ждут"],
  [14, "14 растений ждут"],
  [21, "21 растение ждёт"],
  [22, "22 растения ждут"],
  [25, "25 растений ждут"],
  [101, "101 растение ждёт"],
  [111, "111 растений ждут"],
];

for (const [n, head] of RU) {
  test(`plantCountText ru ${n}: noun and verb agree`, () => {
    assert.equal(plantCountText(n, "ru"), `${head} вашего внимания 🌿`);
  });
}

test("plantCountText defaults to ru", () => {
  assert.equal(plantCountText(1), "1 растение ждёт вашего внимания 🌿");
});

test("plantCountText en 1: plant needs", () => {
  assert.equal(plantCountText(1, "en"), "1 plant needs your attention 🌿");
});

test("plantCountText en 2: plants need", () => {
  assert.equal(plantCountText(2, "en"), "2 plants need your attention 🌿");
});

test("notifTitle stays unchanged", () => {
  assert.equal(notifTitle("ru"), "Ваши цветочки ждут заботы 💚");
  assert.equal(notifTitle("en"), "Your plants need care 💚");
  assert.equal(notifTitle(), "Ваши цветочки ждут заботы 💚");
});

// ---- 16 languages (VAL-I18N-013, VAL-I18N-014) ----

const SIXTEEN = ["en", "ru", "es", "pt-BR", "de", "fr", "it", "tr", "pl", "uk", "id", "ja", "ko", "zh-Hans", "hi", "ar"] as const;
const COUNTS = [0, 1, 2, 3, 5, 11, 21, 22, 100];

test("push forms cover every CLDR plural category of each of the 16 languages", () => {
  assert.deepEqual(Object.keys(PUSH_TEXTS).sort(), [...SIXTEEN].sort());
  for (const code of SIXTEEN) {
    const categories = new Intl.PluralRules(code).resolvedOptions().pluralCategories;
    for (const category of categories) {
      assert.ok(PUSH_TEXTS[code].body[category], `${code} misses ${category}`);
    }
  }
});

for (const code of SIXTEEN) {
  test(`push text ${code}: CLDR form per count, Latin digits, non-empty`, () => {
    const rules = new Intl.PluralRules(code);
    const title = notifTitle(code);
    assert.ok(title.trim().length > 0);
    for (const n of COUNTS) {
      const body = plantCountText(n, code);
      const form = PUSH_TEXTS[code].body[rules.select(n)]!;
      assert.equal(body, form.replace("{n}", String(n)), `${code} ${n}`);
      assert.ok(body.includes(String(n)), `${code} ${n} has Latin digits`);
      assert.doesNotMatch(body, /[\u0660-\u0669\u06F0-\u06F9\u0966-\u096F]/, `${code} ${n} has no non-Latin digits`);
      if (code !== "en" && code !== "ru") {
        assert.notEqual(body, plantCountText(n, "en"), `${code} ${n} differs from English`);
        assert.notEqual(title, notifTitle("en"), `${code} title differs from English`);
      }
    }
  });
}

test("plural spot checks: ru, pl, ar, ja", () => {
  const head = (n: number, code: string) => plantCountText(n, code);
  assert.match(head(21, "ru"), /^21 растение ждёт/);
  assert.match(head(2, "ru"), /^2 растения/);
  assert.match(head(5, "ru"), /^5 растений/);
  assert.equal(head(22, "pl"), PUSH_TEXTS.pl.body.few!.replace("{n}", "22"));
  assert.equal(head(5, "pl"), PUSH_TEXTS.pl.body.many!.replace("{n}", "5"));
  const ar = PUSH_TEXTS.ar.body;
  assert.equal(head(0, "ar"), ar.zero!.replace("{n}", "0"));
  assert.equal(head(1, "ar"), ar.one!.replace("{n}", "1"));
  assert.equal(head(2, "ar"), ar.two!.replace("{n}", "2"));
  assert.equal(head(3, "ar"), ar.few!.replace("{n}", "3"));
  assert.equal(head(11, "ar"), ar.many!.replace("{n}", "11"));
  assert.equal(head(100, "ar"), ar.other!.replace("{n}", "100"));
  assert.deepEqual(Object.keys(PUSH_TEXTS.ja.body), ["other"]);
});

test("an unknown code produces exactly the English text", () => {
  for (const code of ["sv", "xx-YY", "x".repeat(200), ""]) {
    assert.equal(notifTitle(code), notifTitle("en"));
    for (const n of COUNTS) assert.equal(plantCountText(n, code), plantCountText(n, "en"));
  }
});

// Byte-exact texts of the PWA before the 16-language change: old en/ru clients must see no difference.
const PINNED: Record<"en" | "ru", { title: string; bodies: Record<number, string> }> = {
  en: {
    title: "Your plants need care 💚",
    bodies: {
      0: "0 plants need your attention 🌿",
      1: "1 plant needs your attention 🌿",
      2: "2 plants need your attention 🌿",
      5: "5 plants need your attention 🌿",
      21: "21 plants need your attention 🌿",
    },
  },
  ru: {
    title: "Ваши цветочки ждут заботы 💚",
    bodies: {
      0: "0 растений ждут вашего внимания 🌿",
      1: "1 растение ждёт вашего внимания 🌿",
      2: "2 растения ждут вашего внимания 🌿",
      5: "5 растений ждут вашего внимания 🌿",
      21: "21 растение ждёт вашего внимания 🌿",
    },
  },
};

test("pinned: en and ru titles and bodies are byte-identical to the pre-16-language texts", () => {
  for (const lang of ["en", "ru"] as const) {
    assert.equal(notifTitle(lang), PINNED[lang].title);
    for (const [n, body] of Object.entries(PINNED[lang].bodies)) assert.equal(plantCountText(Number(n), lang), body);
  }
});
