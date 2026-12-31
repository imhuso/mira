import en from "../locales/en.json";

export type PluginTranslator = (
  key: string,
  params?: Readonly<Record<string, string | number>>,
) => string;

const EN_MESSAGES: Readonly<Record<string, string>> = en.messages;

export function createMessageTranslator(
  messages: Readonly<Record<string, string>>,
): PluginTranslator {
  return (key, params) => {
    const template = messages[key] ?? EN_MESSAGES[key] ?? key;
    if (!params) return template;
    return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
      const value = params[name];
      return value === undefined ? match : String(value);
    });
  };
}

export const defaultTranslate: PluginTranslator = createMessageTranslator(EN_MESSAGES);
