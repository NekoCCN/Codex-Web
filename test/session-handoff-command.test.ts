import { expect, test } from "bun:test";
import { handoffCommand } from "../src/session-handoff-command.ts";

test("Windows handoff uses literal PowerShell paths and the recorded Native profile", () => {
  const command = handoffCommand({
    cwd: "C:\\Users\\O'Brien\\$work",
    sessionFile: "D:\\history space\\session's.jsonl",
    profile: "C:\\Users\\O'Brien\\.omo\\agent",
  }, "win32");
  expect(command).toBe("& { Set-Location -LiteralPath 'C:\\Users\\O''Brien\\$work' -ErrorAction Stop; " +
    "$env:CODEX_HOME = 'C:\\Users\\O''Brien\\.omo\\agent'; " +
    "& codex resume 'D:\\history space\\session''s.jsonl' }");
});
