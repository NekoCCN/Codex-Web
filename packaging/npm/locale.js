const system = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG
  || Intl.DateTimeFormat().resolvedOptions().locale;
export let cliLocale;

export function setCliLocale(preference) {
  cliLocale = /^zh(?:[-_.@]|$)/iu.test(preference || system) ? "zh-CN" : "en";
}
setCliLocale(process.env.CODEX_WEB_LANG);

/** @param {string} zh @param {string} en */
export const cliTr = (zh, en) => cliLocale === "zh-CN" ? zh : en;
