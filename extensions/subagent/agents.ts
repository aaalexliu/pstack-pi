import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter } from '@earendil-works/pi-coding-agent';

export type AgentDefinition = {
  name: string;
  description: string;
  tools?: string[] | undefined;
  model?: string | undefined;
  role?: string | undefined;
  systemPrompt: string;
};

export const packageRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

export const bundledAgentsDirectories = [
  path.join(packageRoot, 'agents'),
  path.join(packageRoot, 'additions', 'agents'),
];

type AgentFrontmatter = { name?: unknown; description?: unknown; tools?: unknown; model?: unknown; role?: unknown };

function parseToolList(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const tools = raw
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.trim())
    .filter(Boolean);
  return tools.length > 0 ? tools : undefined;
}

export function parseAgent(content: string): AgentDefinition {
  const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content);
  if (typeof frontmatter.name !== 'string' || !frontmatter.name.trim())
    throw new Error('Agent frontmatter needs a name');
  if (typeof frontmatter.description !== 'string' || !frontmatter.description.trim())
    throw new Error('Agent frontmatter needs a description');
  return {
    name: frontmatter.name,
    description: frontmatter.description,
    tools: parseToolList(frontmatter.tools),
    model: typeof frontmatter.model === 'string' ? frontmatter.model : undefined,
    role: typeof frontmatter.role === 'string' ? frontmatter.role : undefined,
    systemPrompt: body.replaceAll('{{PSTACK_ROOT}}', packageRoot),
  };
}
