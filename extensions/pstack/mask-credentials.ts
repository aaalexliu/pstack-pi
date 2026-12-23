import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const masked = '[masked]';

// A field named like a secret: the name ends in one of these words, in any case.
const secretName = String.raw`[A-Za-z0-9_.-]*?(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key)`;

// Two field shapes, matched without regard to case:
// - A quoted value, as in JSON (also JSON inside a JSON string, where each quote has backslashes
//   before it), Python dicts, YAML and code: `"access_token": "..."`, `password = '...'`. The
//   regex finds the opening quote, and `valueEnd` finds the closing one.
// - `KEY=value` with no spaces, as in env files, flags and query strings: `GH_TOKEN=...`. A
//   `$(...)` or `${...}` value is a shell substitution, not a secret.
// An unquoted `key: value` stays, because TypeScript's `token: string` has the same shape.
const fields = new RegExp(
  [
    String.raw`(?<esc>\\*)(?<kq>["']?)${secretName}\k<esc>\k<kq>\s*[:=]\s*\k<esc>(?<vq>["'])`,
    String.raw`(?<![A-Za-z0-9_])${secretName}=(?<bare>(?!\$[({])[^\s"'=&;,)}\]][^\s"'&;,)}\]]*)`,
  ].join('|'),
  'giu',
);

// The end of a quoted value that starts at `from`, or of its line when it has no closing quote.
// At escape depth d a closing quote has `escapes` = 2^d - 1 backslashes before it, and each
// backslash or quote inside the value adds 2^d more, so the closing quote is the first one whose
// run of backslashes has length `escapes` modulo 2^(d+1).
function valueEnd(text: string, from: number, escapes: number, quote: string): number {
  const lineEnd = text.indexOf('\n', from);
  const end = lineEnd === -1 ? text.length : lineEnd;
  for (let index = text.indexOf(quote, from); index !== -1 && index < end; index = text.indexOf(quote, index + 1)) {
    let run = 0;
    while (index - run > from && text[index - run - 1] === '\\') run++;
    if (run % (2 * (escapes + 1)) === escapes) return index - escapes;
  }
  return end;
}

// Credential shapes, matched with case. A match keeps its PEM header or token prefix, which
// says what was masked and is no secret itself.
const shapes = new RegExp(
  [
    // PEM private key blocks, also inside a JSON string where line breaks are `\n`.
    String.raw`(?<pem>-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----)[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)`,
    // JWTs: base64url header and payload, both JSON objects, so both start with `eyJ`.
    String.raw`(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*`,
    String.raw`(?<bearer>\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*`,
    // Known token prefixes: GitHub, AWS access key IDs, OpenAI and Anthropic, Slack, Stripe,
    // Google API keys, GitLab, npm, Linear and Hugging Face.
    String.raw`(?<![A-Za-z0-9_-])(?<prefix>gh[pousr]_|github_pat_|sk-|[sr]k_live_|xox[abeoprs]-|xapp-|glpat-|npm_|lin_api_|lin_oauth_|hf_)[A-Za-z0-9_-]{16,}`,
    String.raw`(?<![A-Za-z0-9])(?<aws>AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])`,
    String.raw`(?<![A-Za-z0-9_-])(?<google>AIza)[A-Za-z0-9_-]{35}`,
  ].join('|'),
  'gu',
);

type Groups = Record<string, string | undefined>;

/** Mask every credential-shaped string in `text`, and count them. */
export function maskCredentials(text: string): { text: string; count: number } {
  let count = 0;
  let fieldsMasked = '';
  let kept = 0;
  for (const match of text.matchAll(fields)) {
    const groups = match.groups as Groups;
    const start = match.index + match[0].length - (groups.bare?.length ?? 0);
    if (start < kept) continue;
    const end =
      groups.vq === undefined
        ? start + (groups.bare?.length ?? 0)
        : valueEnd(text, start, groups.esc?.length ?? 0, groups.vq);
    if (end === start) continue;
    fieldsMasked += `${text.slice(kept, start)}${masked}`;
    kept = end;
    count++;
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

// Agents print config files, API replies and env to check a login, and filter secrets by hand
// when they think of it. This masks credential-shaped strings in what `bash` and `codemode` return,
// before the model and the session log see them. A call nested in a codemode script stays raw, so
// the script can use a token it fetched; what the script prints is masked in its own result.
// Register it after every tool_result handler that puts output back, so it masks that too.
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
