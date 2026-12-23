import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

const section = 'pstack_dead_logins';
const promptWaitMs = 3_000;

type Registry = ExtensionContext['modelRegistry'];

function reason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
  const text = cause && !message.includes(cause) ? `${message}: ${cause}` : message;
  const lineWithoutStack = text.split('\n')[0]!.split('; stack=')[0]!;
  return lineWithoutStack.length > 500 ? `${lineWithoutStack.slice(0, 500)}...` : lineWithoutStack;
}

function checkLogins(
  registry: Registry,
  dead: Map<string, string>,
  onDead?: (provider: string, error: string) => void,
): Promise<unknown> {
  let providers: string[];
  try {
    providers = [...new Set(registry.getAll().map((model) => model.provider))].filter(
      (provider) => registry.getProviderAuthStatus(provider).source === 'stored',
    );
  } catch {
    return Promise.resolve();
  }
  for (const provider of dead.keys()) if (!providers.includes(provider)) dead.delete(provider);
  return Promise.all(
    providers.map(async (provider) => {
      let error: string | undefined;
      try {
        if (!(await registry.getProviderAuth(provider))) error = 'Pi could not resolve the stored credential';
      } catch (cause) {
        error = reason(cause);
      }
      if (error === undefined) {
        dead.delete(provider);
        return;
      }
      dead.set(provider, error);
      onDead?.(provider, error);
    }),
  );
}

const fix = (provider: string): string => `\`pi auth login ${provider}\` (add \`--no-browser\` over ssh)`;

export function registerDeadLogins(pi: ExtensionAPI): void {
  const dead = new Map<string, string>();

  pi.on('session_start', (_event, ctx) => {
    void checkLogins(
      ctx.modelRegistry,
      dead,
      ctx.hasUI
        ? (provider, error) =>
            ctx.ui.notify(
              `Pi's ${provider} login is dead: ${error}\nModels and tools that use it fail until you run ${fix(provider)}.`,
              'warning',
            )
        : undefined,
    );
  });

  pi.on('before_agent_start', async (event, ctx) => {
    await Promise.race([
      checkLogins(ctx.modelRegistry, dead),
      new Promise((done) => setTimeout(done, promptWaitMs).unref()),
    ]);
    if (!dead.size) return;
    event.systemPromptOptions.sections[section] = [...dead]
      .map(
        ([provider, error]) =>
          `Pi's stored ${provider} login is dead (${error}). Models and tools that sign in with it fail, some with only a vague error such as "xAI search unavailable". When one fails, tell the user the ${provider} login is dead and to run ${fix(provider)}; do not spend time finding the cause.`,
      )
      .join('\n');
  });
}
