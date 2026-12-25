import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { judge, readCase, type CaseSpec, type Result, type Seen } from './rules.ts';

const stop = { block: true, reason: 'This run has its answer. Stop here.', terminate: true };

function callText(input: Record<string, unknown>): string {
  for (const key of ['command', 'code', 'path']) {
    const value = input[key];
    if (typeof value === 'string') return value;
  }
  return JSON.stringify(input);
}

function resultText(content: { type: string; text?: string }[]): string {
  return content.map((part) => part.text ?? '').join('\n');
}

function fromEnvironment(): { spec: CaseSpec; outDir: string } {
  const caseFile = process.env.PSTACK_TRIAL_CASE;
  const outDir = process.env.PSTACK_TRIAL_OUT;
  if (!caseFile || !outDir) throw new Error('PSTACK_TRIAL_CASE and PSTACK_TRIAL_OUT must be set');
  return { spec: readCase(caseFile), outDir };
}

export default function gate(pi: ExtensionAPI): void {
  const { spec, outDir } = fromEnvironment();
  const texts = new Map<string, string>();
  let calls = 0;
  let decided = false;
  let providerError: string | undefined;

  const decide = (result: Result | 'error' | 'check', why: string): void => {
    if (decided) return;
    decided = true;
    writeFileSync(join(outDir, 'verdict.json'), `${JSON.stringify({ result, why, calls })}\n`);
  };
  const record = (entry: object): void => appendFileSync(join(outDir, 'calls.jsonl'), `${JSON.stringify(entry)}\n`);
  const decideIfJudged = (seen: Seen): boolean => {
    const judged = judge(spec, seen);
    if (judged) decide(judged.result, judged.why);
    return judged !== undefined;
  };

  pi.on('tool_call', (event) => {
    if (decided) return stop;
    if (event.parentToolCallId) return undefined;
    calls++;
    const call = callText(event.input);
    texts.set(event.toolCallId, call);
    record({ n: calls, tool: event.toolName, call });
    if (decideIfJudged({ on: 'call', tool: event.toolName, call })) return stop;
    if (calls < spec.maxCalls) return undefined;
    decide('undecided', `no deciding step in ${spec.maxCalls} tool calls`);
    return stop;
  });

  pi.on('message_end', (event) => {
    const message = event.message;
    if (decided || message.role !== 'toolResult') return;
    const result = resultText(message.content);
    const failed = message.isError || /Command exited with code [1-9]/.test(result.slice(-200));
    record({ result: message.toolName, failed, head: result.slice(0, 200), tail: result.slice(-2000) });
    const call = texts.get(message.toolCallId) ?? '';
    decideIfJudged({ on: 'result', tool: message.toolName, call, result, failed });
  });

  pi.on('agent_end', (event) => {
    const last = event.messages.findLast((message) => message.role === 'assistant');
    providerError =
      last?.stopReason === 'error' ? (last.errorMessage ?? 'the model call failed').slice(0, 300) : undefined;
  });

  pi.on('agent_settled', () => {
    if (providerError) decide('error', providerError);
    else decide(spec.atEnd, 'the agent finished');
  });
}
