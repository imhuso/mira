import en from "../locales/en.json";

export type IssueBoardTranslate = (
  key: string,
  params?: Readonly<Record<string, string | number>>,
) => string;

const EN_MESSAGES: Readonly<Record<string, string>> = en.messages;

/**
 * Fallback translator matching Kernel's default English locale when plugin helpers
 * are called directly outside a kernel context (e.g. unit tests).
 */
export const fallbackIssueBoardT: IssueBoardTranslate = (key, params) => {
  const template = EN_MESSAGES[key] ?? key;
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
};
