import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const masked = '[masked]';

const secretName = String.raw`[A-Za-z0-9_.-]*?(?:token|secret|password|passwd|(?:api|private|access|secret)[_-]?key)`;

const openingQuote = String.raw`(?<esc>\\*)(?<quote>["'])`;
const newline = String.raw`(?:\n|\\+n)`;
const restOfLine = String.raw`(?:(?!\\n)[^\n])*`;
const searchPrefix = String.raw`(?:[^\s"'#\\]*[^\s"'#\\-]-|(?:[^\s"'#\\]*:)?\d+:|[ \t]*\d+\t)?`;
const restOfYamlLine = String.raw`[^\S\n]*(?:#${restOfLine})?`;

const fields = new RegExp(
  [
    String.raw`(?<keyEsc>\\*)(?<kq>["']?)${secretName}(?<plural>s?)\k<keyEsc>\k<kq>(?:\s*[:=]\s*(?:${openingQuote}|(?<inlineList>\[)(?<!=\[(?=[^\s\\"'#])))|\s*:(?<yamlList>(?=${restOfYamlLine}${newline})))`,
    String.raw`(?<![A-Za-z0-9_])${secretName}=(?<bare>(?!\$[({])[^\s"'=&;,)}\]][^\s"'&;,)}\]]*)`,
  ].join('|'),
  'giu',
);

const afterSeparator = String.raw`[\s,["']|\\[nrt]`;
const inlineGap = [
  String.raw`${newline}(?=(?<prefix>${searchPrefix}))\k<prefix>`,
  String.raw`(?<=${afterSeparator})(?:#|//)${restOfLine}(?=${newline})`,
  String.raw`(?<!${afterSeparator})(?:#|//)`,
  String.raw`/(?!/)`,
  String.raw`[:=](?![\s"'\\])`,
  String.raw`\\+(?!["'\\n])`,
  String.raw`[^\n"'\\[\]{}#/:=]`,
].join('|');
const nextInlineItem = String.raw`(?:${inlineGap})*${openingQuote}`;

const unquotedYamlItem = String.raw`[^\S\n]*-[^\S\n]+(?![\s\\"'])${restOfLine}`;
const nextYamlItem = String.raw`${restOfYamlLine}(?:${newline}${searchPrefix}(?:${unquotedYamlItem}|${restOfYamlLine}))*${newline}${searchPrefix}[^\S\n]*-[^\S\n]+${openingQuote}`;

const shortestListedSecret = 16;
const variableName = /^[A-Z]+\d?(?:_[A-Z]+\d?)+$/u;

function closingQuoteOrLineEnd(text: string, from: number, backslashesBeforeClosing: number, quote: string): number {
  const lineEnd = text.indexOf('\n', from);
  const end = lineEnd === -1 ? text.length : lineEnd;
  const escapePeriod = 2 * (backslashesBeforeClosing + 1);
  for (let index = text.indexOf(quote, from); index !== -1 && index < end; index = text.indexOf(quote, index + 1)) {
    let backslashes = 0;
    while (index - backslashes > from && text[index - backslashes - 1] === '\\') backslashes++;
    if (backslashes % escapePeriod === backslashesBeforeClosing) return index - backslashesBeforeClosing;
  }
  return end;
}

const base64UrlJsonObject = 'eyJ[A-Za-z0-9_-]{8,}';
const shapes = new RegExp(
  [
    String.raw`(?<pem>-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----)[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)`,
    String.raw`(?<![A-Za-z0-9_-])${base64UrlJsonObject}\.${base64UrlJsonObject}\.[A-Za-z0-9_-]*`,
    String.raw`(?<bearer>\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*`,
    String.raw`(?<![A-Za-z0-9_-])(?<prefix>gh[pousr]_|github_pat_|sk-|[sr]k_live_|xox[abeoprs]-|xapp-|glpat-|npm_|lin_api_|lin_oauth_|hf_)[A-Za-z0-9_-]{16,}`,
    String.raw`(?<![A-Za-z0-9])(?<aws>AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])`,
    String.raw`(?<![A-Za-z0-9_-])(?<google>AIza)[A-Za-z0-9_-]{35}`,
  ].join('|'),
  'gu',
);

type Groups = Record<string, string | undefined>;
type Span = { start: number; end: number };

function quotedValue(text: string, start: number, groups: Groups): Span {
  return { start, end: closingQuoteOrLineEnd(text, start, groups.esc?.length ?? 0, groups.quote ?? '"') };
}

function listedSecrets(text: string, from: number, nextItem: string): Span[] {
  const opening = new RegExp(nextItem, 'uy');
  opening.lastIndex = from;
  const items: Span[] = [];
  for (let match = opening.exec(text); match !== null; match = opening.exec(text)) {
    const groups = match.groups as Groups;
    const item = quotedValue(text, opening.lastIndex, groups);
    items.push(item);
    const closing = `${groups.esc ?? ''}${groups.quote ?? ''}`;
    opening.lastIndex = item.end + (text.startsWith(closing, item.end) ? closing.length : 0);
  }
  return items.filter((item) => looksSecret(text, item));
}

function looksSecret(text: string, { start, end }: Span): boolean {
  return end - start >= shortestListedSecret && !variableName.test(text.slice(start, end));
}

function secretsOf(text: string, field: RegExpMatchArray & { index: number }): Span[] {
  const groups = field.groups as Groups;
  const end = field.index + field[0].length;
  if (groups.bare !== undefined) return [{ start: end - groups.bare.length, end }];
  if (groups.inlineList !== undefined) return listedSecrets(text, end, nextInlineItem);
  if (groups.yamlList !== undefined) return listedSecrets(text, end, nextYamlItem);
  const value = quotedValue(text, end, groups);
  return groups.plural === '' || looksSecret(text, value) ? [value] : [];
}

function maskCredentials(text: string): { text: string; count: number } {
  let count = 0;
  let fieldsMasked = '';
  let kept = 0;
  for (const field of text.matchAll(fields)) {
    for (const { start, end } of secretsOf(text, field)) {
      if (start < kept || end === start) continue;
      fieldsMasked += `${text.slice(kept, start)}${masked}`;
      kept = end;
      count++;
    }
  }
  fieldsMasked += text.slice(kept);
  const shapesMasked = fieldsMasked.replace(shapes, (_match, ...args) => {
    const groups = args.at(-1) as Groups;
    count++;
    if (groups.pem !== undefined) return `${groups.pem}${masked}`;
    return `${groups.bearer ?? groups.prefix ?? groups.aws ?? groups.google ?? ''}${masked}`;
  });
  return { text: shapesMasked, count };
}

export function registerMaskCredentials(pi: ExtensionAPI): void {
  pi.on('tool_result', (event) => {
    if ((event.toolName !== 'bash' && event.toolName !== 'codemode') || event.parentToolCallId) return;
    let total = 0;
    const content = event.content.map((item) => {
      if (item.type !== 'text') return item;
      const { text, count } = maskCredentials(item.text);
      total += count;
      return count === 0 ? item : { ...item, text };
    });
    if (total === 0) return;
    const note = `\n[pstack-pi masked ${total === 1 ? 'a credential-shaped value' : `${total} credential-shaped values`} in this output as ${masked}.]`;
    return { content: [...content, { type: 'text' as const, text: note }] };
  });
}
