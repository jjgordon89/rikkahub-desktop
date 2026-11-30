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
  // 裸键名渲染事故的防回潮网:缺键在生产静默回退 key 本身(用户可见但不断流),
  // dev 环境必须 console.error 暴露出来,让"键拼错/漏翻译"在开发期就红。
  ...(import.meta.env.DEV
    ? {
        parseMissingKeyHandler: (key: string, defaultValue?: string) => {
          console.error(`[i18n] missing key: ${key}`, defaultValue ?? "");
        },
      }
    : {}),
});

export default i18n;
