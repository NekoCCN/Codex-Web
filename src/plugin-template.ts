// Only textual placeholders. Values inserted once, with no shell or nested expansion.
export function expandTemplate(body: string, input: string): string {
  if (input.length > 16_000 || body.length > 180_000) throw new RangeError("template_too_large");
  const args: string[] = [];
  let index = 0;
  while (index < input.length) {
    if (/\s/u.test(input[index])) { index++; continue; }
    const start = index;
    const key = /^[A-Z][A-Z_0-9]*=/u.exec(input.slice(start))?.[0] ?? "";
    const quote = input[start + key.length];
    if (quote === "'" || quote === '"') {
      index += key.length + 1;
      let value = key;
      while (index < input.length && input[index] !== quote) {
        if (input[index] === "\\" && input[index + 1] === quote) index++;
        value += input[index++];
      }
      if (index < input.length) { args.push(value); index++; continue; }
      args.push(input.slice(start));
      break;
    }
    while (index < input.length && !/\s/u.test(input[index])) index++;
    args.push(input.slice(start, index));
  }
  const all = args.join(" ");
  const named = new Map(args.filter(v => /^[A-Z][A-Z_0-9]*=/u.test(v)).map(v => {
    const at = v.indexOf("=");
    return [v.slice(0, at), v.slice(at + 1)] as const;
  }));
  let size = body.length;
  return body.replace(/\$(?:\{(@|\d+):-([^}]*)\}|\{@:(\d+)(?::(\d+))?\}|(\d+|@|[A-Z][A-Z_0-9]*))/gu,
    (match, position, fallback, offset, length, simple) => {
      const token = simple ?? position;
      const start = Math.max(0, Number(offset) - 1);
      const text = offset !== undefined ? args.slice(start, length === undefined ? undefined : start + Number(length)).join(" ")
        : token === "@" || token === "ARGUMENTS" ? all : /^\d+$/u.test(token) ? args[Number(token) - 1] : named.get(token) ?? match;
      const replacement = text || fallback || "";
      size += replacement.length - match.length;
      if (size > 180_000) throw new RangeError("template_too_large");
      return replacement;
    });
}
