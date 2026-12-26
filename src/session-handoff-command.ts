type Handoff = { readonly cwd: string; readonly sessionFile: string; readonly profile?: string };

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
const powershellQuote = (value: string): string => `'${value.replace(/['‘’‚‛]/gu, quote => quote + quote)}'`;

export function handoffCommand({ cwd, sessionFile, profile }: Handoff, platform = process.platform): string {
  if (platform === "win32") {
    const scoped = profile === undefined ? "" : `$env:CODEX_HOME = ${powershellQuote(profile)}; `;
    return `& { Set-Location -LiteralPath ${powershellQuote(cwd)} -ErrorAction Stop; ` +
      `${scoped}& codex resume ${powershellQuote(sessionFile)} }`;
  }
  const scoped = profile === undefined ? "" : `CODEX_HOME=${shellQuote(profile)} `;
  return `cd ${shellQuote(cwd)} && ${scoped}codex resume ${shellQuote(sessionFile)}`;
}
