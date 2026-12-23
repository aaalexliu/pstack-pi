import { appendFileSync } from 'node:fs';
import http from 'node:http';
import { parseJson } from '../../../scripts/json.mjs';

/** @typedef {{ type: string, text?: string, name?: string }} Part */
/** @typedef {{ role?: string, content: string | Part[] }} Message */

/**
 * Loopback stand-in for the Anthropic Messages API. Each reply names the login that
 * sent the request: "key=client-a" for a key containing CLIENT_A, "key=hub" for HUB,
 * "key=default" for DEFAULT. A user message containing DELEGATE gets a `subagent` tool call with
 * wait: true that runs in CHILD_CWD (default /tmp) with CHILD_MODEL. "RESUME <session file>" gets a
 * `subagent_resume` call whose message is RESUMED-CHILD, then a `bash` call that waits until this log
 * holds the resumed child's request, so the parent outlives the fire-and-forget child.
 */
const [port, log] = [Number(process.argv[2]), String(process.argv[3])];

http
  .createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const key = String(request.headers['x-api-key'] ?? request.headers.authorization ?? '');
      const label = /CLIENT_A/u.test(key)
        ? 'client-a'
        : /HUB/u.test(key)
          ? 'hub'
          : /DEFAULT/u.test(key)
            ? 'default'
            : 'unknown';
      /** @type {{ model?: string, messages?: Message[] }} */
      let parsed;
      try {
        parsed = parseJson(body);
      } catch {
        parsed = {};
      }
      /** @param {Message} [message] @returns {Part[]} */
      const parts = (message) =>
        Array.isArray(message?.content) ? message.content : [{ type: 'text', text: String(message?.content ?? '') }];
      const blocks = parts(parsed.messages?.at(-1));
      const afterTool = blocks.some((block) => block.type === 'tool_result');
      const text = blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
      const delegate = !afterTool && text.includes('DELEGATE');
      const resume = afterTool ? undefined : /RESUME (\S+)/u.exec(text)?.[1];
      // Pi appends custom messages after the resume message, so look through every user message.
      const resumed = parsed.messages?.some(
        (message) =>
          message.role === 'user' &&
          parts(message).some((block) => block.type === 'text' && block.text?.includes('RESUMED-CHILD')),
      )
        ? { resumed: true }
        : {};
      const afterResume =
        afterTool &&
        parts(parsed.messages?.at(-2)).some((block) => block.type === 'tool_use' && block.name === 'subagent_resume');
      appendFileSync(log, `${JSON.stringify({ label, model: parsed.model, delegate, afterTool, ...resumed })}\n`);
      if (!request.url?.startsWith('/v1/messages')) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_mock' });
      /** @param {string} type @param {Record<string, unknown>} data */
      const send = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('message_start', {
        message: {
          id: 'msg_mock',
          type: 'message',
          role: 'assistant',
          model: parsed.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      });
      /** @param {string} id @param {string} name @param {object} input */
      const call = (id, name, input) => {
        send('content_block_start', { index: 0, content_block: { type: 'tool_use', id, name, input: {} } });
        send('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
        });
      };
      const toolCall = Boolean(resume) || afterResume;
      if (resume) {
        call('toolu_resume', 'subagent_resume', { sessionPath: resume, name: 'resumed', message: 'RESUMED-CHILD' });
      } else if (afterResume) {
        call('toolu_wait', 'bash', {
          command: `for i in $(seq 600); do grep -q '"resumed":true' '${log}' && break; sleep 0.1; done`,
        });
      } else if (delegate) {
        call('toolu_mock', 'subagent', {
          name: 'child',
          agent: 'general-purpose',
          task: 'hi',
          cwd: process.env.CHILD_CWD ?? '/tmp',
          model: process.env.CHILD_MODEL,
          wait: true,
        });
      } else {
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', {
          index: 0,
          delta: { type: 'text_delta', text: `${afterTool ? 'parent-after-subagent ' : ''}key=${label}` },
        });
      }
      send('content_block_stop', { index: 0 });
      send('message_delta', {
        delta: { stop_reason: delegate || toolCall ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 2 },
      });
      send('message_stop', {});
      response.end();
    });
  })
  .listen(port, '127.0.0.1');
