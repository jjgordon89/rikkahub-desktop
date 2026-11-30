import i18n from "i18next";
import { initReactI18next } from "react-i18next";

import enUSCommon from "./locales/en-US/common.json";
import enUSInput from "./locales/en-US/input.json";
import enUSMarkdown from "./locales/en-US/markdown.json";
import enUSMessage from "./locales/en-US/message.json";
import enUSPage from "./locales/en-US/page.json";
import enUSSettings from "./locales/en-US/settings.json";

const SUPPORTED_LANGUAGES = ["en-US"] as const;

function getInitialLanguage(): (typeof SUPPORTED_LANGUAGES)[number] {
  return "en-US";
}

void i18n.use(initReactI18next).init({
  resources: {
    "en-US": {
      common: enUSCommon,
      input: enUSInput,
      markdown: enUSMarkdown,
      message: enUSMessage,
      page: enUSPage,
      settings: enUSSettings,
    },
  },
  lng: getInitialLanguage(),
  fallbackLng: "en-US",
  supportedLngs: [...SUPPORTED_LANGUAGES],
  defaultNS: "common",
  ns: ["common", "input", "markdown", "message", "page", "settings"],
  interpolation: {
    escapeValue: false,
  },
  // Guard against raw i18n keys: production falls back silently to the key,
  // while dev logs console.error to catch typos and missing translations early.
  ...(import.meta.env.DEV
    ? {
        parseMissingKeyHandler: (key: string, defaultValue?: string) => {
          console.error(`[i18n] missing key: ${key}`, defaultValue ?? "");
        },
      }
    : {}),
});

export default i18n;
