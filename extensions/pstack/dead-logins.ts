import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

// Providers end Pi's logins on their own: xAI's died on two Macs the same day, and Anthropic's last about 28 days.
// Extensions such as pi-web-access then fail with a generic "unavailable", so the first sign was a session that
// needed the login and fell back to other sources (ALE-633). This checks each stored login when a session starts.
const section = 'pstack_dead_logins';
// A prompt waits this long for the check; Pi gives a refresh 15 seconds.
const promptWaitMs = 3_000;

type Registry = ExtensionContext['modelRegistry'];
type DeadLogin = { provider: string; error: string };

function reason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
  const text = cause && !message.includes(cause) ? `${message}: ${cause}` : message;
  // Pi's refresh errors can carry the stack after "; stack=" on the same line.
  const line = text.split('\n')[0].split('; stack=')[0];
  return line.length > 500 ? `${line.slice(0, 500)}...` : line;
}

/** Each provider whose stored login no longer resolves, the way `pi auth check` finds it: an expired token gets one refresh. */
async function deadLogins(registry: Registry): Promise<DeadLogin[]> {
  const providers = [...new Set(registry.getAll().map((model) => model.provider))]
    .filter((provider) => registry.getProviderAuthStatus(provider).source === 'stored');
  const checks = await Promise.all(providers.map(async (provider) => {
    try {
      await registry.getProviderAuth(provider);
      return undefined;
    } catch (error) {
      return { provider, error: reason(error) };
    }
  }));
  return checks.filter((check) => check !== undefined);
}

const fix = (provider: string): string => `\`pi auth login ${provider}\` (add \`--no-browser\` over ssh)`;

export function registerDeadLogins(pi: ExtensionAPI): void {
  pi.on('session_start', (_event, ctx) => {
    if (!ctx.hasUI) return;
    void deadLogins(ctx.modelRegistry).catch(() => []).then((dead) => {
      for (const { provider, error } of dead) {
        ctx.ui.notify(`Pi's ${provider} login is dead: ${error}\nModels and tools that use it fail until you run ${fix(provider)}.`, 'warning');
      }
    });
  });

  pi.on('before_agent_start', async (event, ctx) => {
    // Check again, so a login made with /login since the session started clears the warning.
    const check = deadLogins(ctx.modelRegistry).catch(() => []);
    const dead = await Promise.race([check, new Promise<undefined>((done) => setTimeout(() => done(undefined), promptWaitMs).unref())]);
    if (!dead?.length) return;
    event.systemPromptOptions.sections[section] = dead.map(({ provider, error }) =>
      `Pi's stored ${provider} login is dead (${error}). Models and tools that sign in with it fail, some with only a vague error such as "xAI search unavailable". When one fails, tell the user the ${provider} login is dead and to run ${fix(provider)}; do not spend time finding the cause.`,
    ).join('\n');
  });
}
