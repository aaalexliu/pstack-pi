import assert from 'node:assert/strict';
import test from 'node:test';
import { runPiSmoke } from './harness/runner.mjs';

const delegation = ['subagent', 'subagent_interrupt', 'subagent_resume', 'subagents_list'];

/** @param {import('./harness/provider.mjs').WireRequest} request */
function toolNames(request) {
  return Array.isArray(request.tools) ? request.tools.map((tool) => tool.function.name) : [];
}

/** @param {import('./harness/provider.mjs').WireRequest} request @param {string} id */
function toolResult(request, id) {
  assert.ok(Array.isArray(request.messages));
  return JSON.stringify(
    request.messages.find((message) => message.role === 'tool' && message.tool_call_id === id)?.content,
  );
}

test('a lead started the way the runner starts it has both delegation tool sets', async () => {
  await runPiSmoke({
    launchEnvironment: { PI_SUBAGENT_ID: 'KEY-1', PI_SUBAGENT_ACTIVITY_FILE: '/dev/null' },
    fixture: {
      script: [
        {
          reply: { kind: 'text', text: 'lead ready' },
          check: (request) => {
            for (const tool of delegation) assert.ok(toolNames(request).includes(tool), `Lead has ${tool}`);
          },
        },
      ],
    },
    expectedText: 'lead ready',
  });
});

test('a sub-lead and a pi -p it starts have no delegation tools', async () => {
  const final = 'sub-lead checked';
  await runPiSmoke({
    launchEnvironment: {
      PI_DENY_TOOLS: 'subagent,subagent_interrupt,subagents_list,subagent_resume',
      PI_SUBAGENT_NAME: 'ALE-50',
      PI_SUBAGENT_AGENT: 'sub-lead',
      PI_SUBAGENT_AUTO_EXIT: '1',
    },
    expectedRequests: 3,
    expectedText: final,
    fixture: {
      script: [
        {
          reply: { kind: 'tool', id: 'nested', name: 'bash', arguments: { command: 'pi -p "say nested"' } },
          check: (request) => {
            for (const tool of delegation) assert.ok(!toolNames(request).includes(tool), `Sub-lead lacks ${tool}`);
            assert.ok(toolNames(request).includes('bash'));
          },
        },
        {
          reply: { kind: 'text', text: 'nested reply' },
          check: (request) => {
            assert.ok(toolNames(request).includes('pstack_todo'), 'Nested pi -p loaded the package');
            for (const tool of delegation) assert.ok(!toolNames(request).includes(tool), `Nested pi -p lacks ${tool}`);
          },
        },
        {
          reply: { kind: 'text', text: final },
          check: (request) => assert.match(toolResult(request, 'nested'), /nested reply/),
        },
      ],
    },
  });
});
