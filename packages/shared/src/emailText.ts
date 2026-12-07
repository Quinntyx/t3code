// Brackets, quotes, commas, and Markdown delimiters end a URL or path token; a lone `~` does not.
const PATH_TOKEN = /(?:[\p{L}\p{N}_/.:@%+=&?#-]|(?<!~)~(?!~))+/gu;
const FILE_EXTENSION = /^\.[a-z][a-z0-9]*(?::\d+){0,2}$/i;
// `_yes_/_no_`: each side of a slash is its own emphasis span, so the word is not a path.
const EMPHASIS_ALTERNATIVES = /^_[^/]+_(?:\/_[^/]+_)+$/;
// Word characters in any script; callers pass two code units so a letter outside the BMP matches whole.
const WORD_CHARACTER_AFTER = /^[\p{L}\p{M}\p{N}_]/u;

/**
 * Starts of underscore runs that belong to a URL, path, or filename, not to emphasis.
 * A run ending the token stays a delimiter so emphasis wrapped around the token still closes.
 * Shared between TipTap's rich-text parser and the HTML email Markdown renderer so they cannot drift.
 */
export function literalUnderscoreRuns(text: string): Set<number> {
  const literal = new Set<number>();
  if (!text.includes("_")) return literal;
  for (const match of text.matchAll(PATH_TOKEN)) {
    const token = match[0];
    let bodyEnd = token.length;
    while (bodyEnd > 0 && ".:?".includes(token[bodyEnd - 1]!)) bodyEnd -= 1;
    if (EMPHASIS_ALTERNATIVES.test(token.slice(0, bodyEnd))) continue;
    while (bodyEnd > 0 && token[bodyEnd - 1] === "_") bodyEnd -= 1;
    const body = token.slice(0, bodyEnd);
    // A slash alone is prose (`and/_or_`); a path also has a dot, a scheme or port, or a root.
    const isPath = body.includes("/")
      ? /^~?\/|[.:]/.test(body)
      : FILE_EXTENSION.test(body.slice(body.lastIndexOf(".")));
    if (!isPath) continue;
    let closesInside = false;
    let start = body.indexOf("_");
    while (start !== -1) {
      let end = start;
      while (body[end] === "_") end += 1;
      if (start > 0) {
        literal.add(match.index + start);
        closesInside ||= !WORD_CHARACTER_AFTER.test(body.slice(end, end + 2));
      }
      start = body.indexOf("_", end);
    }
    // A leading run could only pair with a run inside the name, as in `__init__.py`.
    if (closesInside && body[0] === "_") literal.add(match.index);
  }
  return literal;
}

/**
 * Splits an RFC 5322 address list header or user-typed recipient string into individual mailbox entries.
 * Respects quoted strings with `\` escapes, nested `(...)` comments, `<...>` route-addrs, and group syntax.
 */
export function parseEmailAddressList(raw: string | undefined): Array<string> {
  if (!raw) return [];
  const result: Array<string> = [];
  let current = "";
  let inQuotes = false;
  let inAngles = false;
  let commentDepth = 0;
  let inGroup = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;

    if (inQuotes) {
      if (ch === "\\" && i + 1 < raw.length) {
        current += ch + raw[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inQuotes = false;
      }
      current += ch;
      continue;
    }

    if (commentDepth > 0) {
      if (ch === "\\" && i + 1 < raw.length) {
        current += ch + raw[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === "(") {
        commentDepth += 1;
      } else if (ch === ")") {
        commentDepth -= 1;
      }
      current += ch;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === "(") {
      commentDepth = 1;
      current += ch;
      continue;
    }
    if (ch === "<") {
      inAngles = true;
      current += ch;
      continue;
    }
    if (ch === ">") {
      inAngles = false;
      current += ch;
      continue;
    }

    if (!inAngles) {
      if (ch === ":" && !inGroup && !current.includes("@") && !/^mailto$/i.test(current.trim())) {
        // RFC 5322 group prefix (`Group Name: a@x.com, b@y.com;`): drop the group label and parse members.
        current = "";
        inGroup = true;
        continue;
      }
      if (ch === "," || ch === ";" || ch === "\n" || ch === "\r") {
        const trimmed = current.trim();
        if (trimmed) result.push(trimmed);
        current = "";
        if (ch === ";") {
          inGroup = false;
        }
        continue;
      }
    }

    current += ch;
  }

  const trimmed = current.trim();
  if (trimmed) result.push(trimmed);
  return result;
}
