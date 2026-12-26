import { el, num, object, str } from "./dom.ts";
import type { Wire } from "./dom.ts";
import { knownActivityState, timeText } from "./native-activity.ts";
import { tr, uiLocale } from "./locale.ts";

const opaqueRuntimeKey = /^[0-9a-f]{64}$/u;
export const runtimeKey = (value: unknown): string => typeof value === "string" && opaqueRuntimeKey.test(value) ? value : "";
export const executionTime = (value: unknown): number | undefined => {
  const time = num(value);
  return time !== undefined && Number.isSafeInteger(time) && Math.abs(time) <= 8.64e15 ? time : undefined;
};
const clockNumber = new Intl.NumberFormat(uiLocale);
export function elapsedText(start: number | undefined, end: number | undefined): string {
  if (start === undefined || end === undefined || end < start) return "";
  const seconds = Math.floor((end - start) / 1000);
  const minutes = clockNumber.format(Math.floor(seconds / 60));
  const remainder = clockNumber.format(seconds % 60);
  return seconds < 60 ? tr(`${remainder} 秒`, `${remainder}s`) : tr(`${minutes} 分 ${remainder} 秒`, `${minutes}m ${remainder}s`);
}

export function executionText(value: string, direction: "auto" | "ltr" = "auto"): HTMLElement {
  const text = el("bdi", "", value);
  text.dir = direction;
  return text;
}
