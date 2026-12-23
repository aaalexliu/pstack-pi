const NAME = String.raw`(?:\[[\w$.]+\]|[\w$.]+)`;
const NAMES = new Map([
  ['type', /^$/],
  ['returns', /^$/],
  ['param', new RegExp(`^${NAME}$`)],
  ['property', new RegExp(`^${NAME}$`)],
  ['typedef', /^\w+$/],
  ['template', /^\w+(?:, *\w+)*$/],
]);

/** @param {string} text */
function afterType(text) {
  if (!text.startsWith('{')) return text;
  let depth = 0;
  for (let at = 0; at < text.length; at++) {
    if (text[at] === '{') depth++;
    if (text[at] === '}' && --depth === 0) return text.slice(at + 1).trim();
  }
  return undefined;
}

/** @param {string} line */
function isTypeLine(line) {
  return line.split(/(?:^|\s)@(?=[a-z]+(?:\s|$))/).every((part, index) => {
    if (index === 0) return part === '';
    const tag = /^[a-z]+/.exec(part)?.[0] ?? '';
    const rest = afterType(part.slice(tag.length).trim());
    return rest !== undefined && NAMES.get(tag)?.test(rest) === true;
  });
}

/** @param {string} body */
function isTypeBlock(body) {
  if (!body.startsWith('*')) return false;
  const lines = body.split('\n').map((line) => line.replace(/^\s*\*+/, '').trim());
  return lines.some(Boolean) && lines.filter(Boolean).every(isTypeLine);
}

/** @param {{type: string, value: string}} comment @param {string} filename */
function isAllowed({ type, value }, filename) {
  if (type === 'Shebang') return true;
  if (type === 'Line') return /^ (?:@ts-expect-error|eslint-disable-next-line [\w@/-]+(?:, [\w@/-]+)*)$/.test(value);
  return filename.endsWith('.mjs') && isTypeBlock(value);
}

/** @type {import('eslint').Rule.RuleModule} */
export const noComments = {
  create: (context) => ({
    Program() {
      for (const comment of context.sourceCode.getAllComments()) {
        if (isAllowed(comment, context.filename) || !comment.loc) continue;
        context.report({
          loc: comment.loc,
          message: "Say this in a name, a type, a test's title or the README that covers this file, not in a comment.",
        });
      }
    },
  }),
};
