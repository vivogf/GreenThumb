// Care reminder title and body, shared by the web, FCM and Expo branches of POST /api/push/check-plants.
import { canonicalLanguage, type AppLanguage } from "../i18n/languages";

export type ReminderLang = AppLanguage;

type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };

/**
 * Title and body per language. A body form is picked by Intl.PluralRules(<code>).select(count); `{n}` is
 * replaced by the count in Latin digits. The en and ru texts are byte-identical to the texts before the
 * 16-language change (pinned in text.test.ts).
 */
export const PUSH_TEXTS: Record<AppLanguage, { title: string; body: PluralForms }> = {
  en: {
    title: "Your plants need care 💚",
    body: { one: "{n} plant needs your attention 🌿", other: "{n} plants need your attention 🌿" },
  },
  ru: {
    title: "Ваши цветочки ждут заботы 💚",
    body: {
      one: "{n} растение ждёт вашего внимания 🌿",
      few: "{n} растения ждут вашего внимания 🌿",
      many: "{n} растений ждут вашего внимания 🌿",
      other: "{n} растения ждут вашего внимания 🌿",
    },
  },
  es: {
    title: "Tus plantas necesitan cuidado 💚",
    body: {
      one: "{n} planta necesita tu atención 🌿",
      many: "{n} de plantas necesitan tu atención 🌿",
      other: "{n} plantas necesitan tu atención 🌿",
    },
  },
  "pt-BR": {
    title: "Suas plantas precisam de cuidado 💚",
    body: {
      one: "{n} planta precisa da sua atenção 🌿",
      many: "{n} de plantas precisam da sua atenção 🌿",
      other: "{n} plantas precisam da sua atenção 🌿",
    },
  },
  de: {
    title: "Deine Pflanzen brauchen Pflege 💚",
    body: { one: "{n} Pflanze braucht deine Aufmerksamkeit 🌿", other: "{n} Pflanzen brauchen deine Aufmerksamkeit 🌿" },
  },
  fr: {
    title: "Vos plantes ont besoin de soin 💚",
    body: {
      one: "{n} plante a besoin de votre attention 🌿",
      many: "{n} de plantes ont besoin de votre attention 🌿",
      other: "{n} plantes ont besoin de votre attention 🌿",
    },
  },
  it: {
    title: "Le tue piante hanno bisogno di cure 💚",
    body: {
      one: "{n} pianta ha bisogno della tua attenzione 🌿",
      many: "{n} di piante hanno bisogno della tua attenzione 🌿",
      other: "{n} piante hanno bisogno della tua attenzione 🌿",
    },
  },
  tr: {
    title: "Bitkilerin bakım bekliyor 💚",
    body: { one: "{n} bitki ilgini bekliyor 🌿", other: "{n} bitki ilgini bekliyor 🌿" },
  },
  pl: {
    title: "Twoje rośliny potrzebują opieki 💚",
    body: {
      one: "{n} roślina czeka na Twoją uwagę 🌿",
      few: "{n} rośliny czekają na Twoją uwagę 🌿",
      many: "{n} roślin czeka na Twoją uwagę 🌿",
      other: "{n} rośliny czeka na Twoją uwagę 🌿",
    },
  },
  uk: {
    title: "Ваші рослини чекають на турботу 💚",
    body: {
      one: "{n} рослина чекає на вашу увагу 🌿",
      few: "{n} рослини чекають на вашу увагу 🌿",
      many: "{n} рослин чекають на вашу увагу 🌿",
      other: "{n} рослини чекають на вашу увагу 🌿",
    },
  },
  id: {
    title: "Tanamanmu butuh perawatan 💚",
    body: { other: "{n} tanaman membutuhkan perhatianmu 🌿" },
  },
  ja: {
    title: "植物のお世話の時間です 💚",
    body: { other: "{n}株の植物がお世話を待っています 🌿" },
  },
  ko: {
    title: "식물을 돌봐 주세요 💚",
    body: { other: "식물 {n}개가 관심을 기다리고 있어요 🌿" },
  },
  "zh-Hans": {
    title: "你的植物需要照顾 💚",
    body: { other: "有 {n} 株植物需要你的关注 🌿" },
  },
  hi: {
    title: "आपके पौधों को देखभाल चाहिए 💚",
    body: { one: "{n} पौधे को आपका ध्यान चाहिए 🌿", other: "{n} पौधों को आपका ध्यान चाहिए 🌿" },
  },
  ar: {
    title: "نباتاتك بحاجة إلى العناية 💚",
    body: {
      zero: "{n} نباتات تحتاج إلى اهتمامك 🌿",
      one: "{n} نبتة تحتاج إلى اهتمامك 🌿",
      two: "{n} نبتتان تحتاجان إلى اهتمامك 🌿",
      few: "{n} نباتات تحتاج إلى اهتمامك 🌿",
      many: "{n} نبتة تحتاج إلى اهتمامك 🌿",
      other: "{n} نبتة تحتاج إلى اهتمامك 🌿",
    },
  },
};

const RULES = new Map<AppLanguage, Intl.PluralRules>();

function rulesFor(lang: AppLanguage): Intl.PluralRules {
  let rules = RULES.get(lang);
  if (!rules) {
    rules = new Intl.PluralRules(lang);
    RULES.set(lang, rules);
  }
  return rules;
}

/** Unknown codes get English. */
function textsFor(lang: string): { lang: AppLanguage; texts: (typeof PUSH_TEXTS)[AppLanguage] } {
  const code = canonicalLanguage(lang) ?? "en";
  return { lang: code, texts: PUSH_TEXTS[code] };
}

/** Body line for the number of plants needing care; noun and verb agree with the count. */
export function plantCountText(count: number, lang: string = "ru"): string {
  const { lang: code, texts } = textsFor(lang);
  const form = texts.body[rulesFor(code).select(count)] ?? texts.body.other;
  return form.replace("{n}", String(count));
}

export function notifTitle(lang: string = "ru"): string {
  return textsFor(lang).texts.title;
}
