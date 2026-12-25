import type { Config } from './config.ts';
import { limit, sleep, timers } from './timers.ts';
import { routineTokenCommand, tokenCommand } from './writes.ts';

export type Fetch = typeof fetch;
export type Gql = <T>(query: string, variables: Record<string, unknown>) => Promise<T>;
type Answer<T> = { data?: T; errors?: { extensions?: { code?: string } }[] };

async function send<T>(
  fetchFn: Fetch,
  token: string,
  body: Record<string, unknown>,
  signal?: ReturnType<typeof limit>,
) {
  const res = await fetchFn('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  return { res, body: (await res.json()) as Answer<T> };
}

function dataOf<T>({ res, body }: { res: Response; body: Answer<T> }): T {
  if (!res.ok || body.errors || !body.data)
    throw new Error(`Linear ${res.status}: ${JSON.stringify(body.errors ?? body)}`);
  return body.data;
}

export const transport =
  (config: Config, fetchFn: Fetch): Gql =>
  async <T>(query: string, variables: Record<string, unknown>) => {
    for (;;) {
      const answer = await send<T>(fetchFn, await tokenCommand(config.linearTokenCommand), { query, variables });
      const { res, body } = answer;
      if (res.status !== 429 && !body.errors?.some((e) => e.extensions?.code === 'RATELIMITED')) return dataOf(answer);
      const retryAfter = res.headers.get('Retry-After');
      console.log(`Linear rate limit hit; waiting ${timers.rateLimitWait(retryAfter) / 1000} s`);
      await sleep(timers.rateLimitWait(retryAfter));
    }
  };

export const routineTransport =
  (linearTokenCommand: string, fetchFn: Fetch): Gql =>
  async <T>(query: string, variables: Record<string, unknown>) => {
    const token = routineTokenCommand(linearTokenCommand);
    return dataOf(await send<T>(fetchFn, token, { query, variables }, limit(timers.routineCall)));
  };
