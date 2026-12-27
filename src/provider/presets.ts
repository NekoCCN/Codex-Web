import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { record } from "../protocol.ts";
import type { Catalog } from "./catalog.ts";
import { presetSlot, presetValue, type ProviderControl } from "./controls.ts";
import { changed, readProfile, unconfirmed } from "./resource-profile.ts";

const key = randomBytes(32);
const slots = z.record(presetSlot, presetValue);
type Action = Extract<ProviderControl, { action: "presets" | "preset_change" }>;

export async function presets(catalog: Catalog, cwd: string, session: string, action: Action) {
  const read = async () => {
    const profile = await readProfile(catalog.rpc, cwd, catalog.skillProfile);
    const parsed = slots.safeParse(record(profile.user.tui).presets ?? {});
    if (!parsed.success || !profile.exclusive("tui", "presets")) throw changed();
    const revision = createHmac("sha256", key).update(JSON.stringify([session, profile.identity])).digest("hex");
    return { profile, revision, values: parsed.data };
  };
  const { profile, revision, values } = await read();
  const slot = action.slot;
  if (slot === undefined) {
    return { revision, items: Object.entries(values).map(([slot, value]) => ({ slot, label: value.label })) };
  }
  if (revision !== action.revision) throw changed();
  if (action.action === "presets") return { value: values[slot] ?? null };
  const value = action.value;
  if (!value && !values[slot]) throw changed();
  try {
    const reply = await catalog.rpc.request("config/value/write", {
      keyPath: "tui.presets." + slot, value, mergeStrategy: "replace", expectedVersion: profile.version,
    }, 15_000);
    if (reply.status !== "ok" || reply.filePath !== profile.path || !reply.version || reply.overriddenMetadata) throw unconfirmed();
    // Removing the last preset normalizes away the empty table in config/read.
    // Verify the complete slot map, including every untouched sibling.
    if (value) values[slot] = value;
    else delete values[slot];
    if (JSON.stringify((await read()).values) !== JSON.stringify(values)) throw unconfirmed();
    return { ok: true };
  } catch { throw unconfirmed(); }
}
