import { routineTransport, type Fetch } from './linear-api.ts';
import { issueCreate } from './linear-writes.ts';
import { marks } from './marks.ts';
import { lastDue, type Routine } from './schedule.ts';
import { sleep, timers } from './timers.ts';

type Setup = { linearTokenCommand: string; team: string; runnerUser: string; routines?: Routine[] };
const pad = (n: number) => String(n).padStart(2, '0');

export async function createDueRoutines(config: Setup, fetchFn: Fetch, now = new Date()) {
  const routines = config.routines ?? [];
  const gql = routineTransport(config.linearTokenCommand, fetchFn);
  for (const r of routines) {
    try {
      const due = lastDue(r.schedule, now);
      const mark = `${marks.routine}${r.name} ${due.toISOString()}`;
      const found = await gql<{ issues: { nodes: unknown[] } }>(
        'query Marked($team: String!, $mark: String!) { issues(first: 1, includeArchived: true, filter: { team: { key: { eq: $team } }, description: { contains: $mark } }) { nodes { id } } }',
        { team: config.team, mark },
      );
      if (found.issues.nodes.length) continue;
      const ids = await gql<{
        teams: { nodes: { id: string; states: { nodes: { id: string; name: string }[] } }[] };
        users: { nodes: { id: string }[] };
        issueLabels: { nodes: { id: string }[] };
      }>(
        'query Ids($team: String!, $user: String!, $label: String!) { teams(filter: { key: { eq: $team } }) { nodes { id states { nodes { id name } } } } users(filter: { name: { eq: $user } }) { nodes { id } } issueLabels(filter: { name: { eq: $label }, or: [{ team: { key: { eq: $team } } }, { team: { null: true } }] }) { nodes { id } } }',
        { team: config.team, user: config.runnerUser, label: r.repo },
      );
      const team = ids.teams.nodes[0];
      const state = team?.states.nodes.find((s) => s.name === 'Todo');
      if (!team || !state || !ids.users.nodes[0] || !ids.issueLabels.nodes[0])
        throw new Error(
          `Linear lacks team ${config.team}, its Todo state, user ${config.runnerUser}, or label ${r.repo}`,
        );
      const date = `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}`;
      const created = await issueCreate(gql, {
        teamId: team.id,
        stateId: state.id,
        delegateId: ids.users.nodes[0].id,
        labelIds: [ids.issueLabels.nodes[0].id],
        title: `${r.title} (${date})`,
        description: `${r.prompt}\n\n${mark}`,
      });
      if (!created) throw new Error('Linear refused to create the issue');
      console.log(`Routine ${r.name}: created the ${date} run`);
    } catch (error) {
      console.error(`Routine ${r.name}: failed; the next poll tries again`, error);
    }
  }
}

export async function routinesThenUpdates(
  config: Setup & { pollSeconds: number },
  fetchFn: Fetch,
  update: () => Promise<unknown>,
) {
  for (;;) {
    await createDueRoutines(config, fetchFn);
    for (let waited = 0; waited < timers.backupPoll; waited += timers.checkoutUpdate(config)) {
      await update();
      await sleep(timers.checkoutUpdate(config));
    }
  }
}
