/**
 * Reads a Python list of strings written as text, such as "['a', \"b's\", 'c\\n']".
 * Some published datasets (MMMU-Pro's `options`, its `img_type`) store a list that way.
 * Only strings are accepted; anything else returns null rather than a guess.
 */

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', "0": "\0", a: "\x07", b: "\b", f: "\f", v: "\v" };

export function parsePyStringList(text: string): string[] | null {
  const s = text.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return null;
  const out: string[] = [];
  let i = 1;
  const skip = () => {
    while (i < s.length && /\s/.test(s[i]!)) i++;
  };
  skip();
  if (s[i] === "]") return i === s.length - 1 ? out : null;
  while (i < s.length) {
    skip();
    const quote = s[i];
    if (quote !== "'" && quote !== '"') return null;
    i++;
    let value = "";
    let closed = false;
    while (i < s.length) {
      const c = s[i]!;
      if (c === "\\") {
        const next = s[i + 1];
        if (next === undefined) return null;
        if (next === "x" || next === "u") {
          const len = next === "x" ? 2 : 4;
          const hex = s.slice(i + 2, i + 2 + len);
          if (!new RegExp(`^[0-9a-fA-F]{${len}}$`).test(hex)) return null;
          value += String.fromCharCode(parseInt(hex, 16));
          i += 2 + len;
          continue;
        }
        // Python keeps a backslash it does not recognise, so this does too.
        value += ESCAPES[next] ?? `\\${next}`;
        i += 2;
        continue;
      }
      if (c === quote) {
        closed = true;
        i++;
        break;
      }
      value += c;
      i++;
    }
    if (!closed) return null;
    out.push(value);
    skip();
    if (s[i] === ",") {
      i++;
      skip();
      if (s[i] === "]") return i === s.length - 1 ? out : null;
      continue;
    }
    if (s[i] === "]") return i === s.length - 1 ? out : null;
    return null;
  }
  return null;
}
