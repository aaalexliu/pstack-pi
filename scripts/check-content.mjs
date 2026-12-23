import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseDocument } from 'yaml';
import { parseAgent } from '../extensions/subagent/agents.ts';
import { parseJson } from './json.mjs';
import { parseLock, parseManifest, sha256, transformDigest } from './sync-upstream.mjs';

/** @typedef {{disposition: import('./sync-upstream.mjs').Disposition, locked: import('./sync-upstream.mjs').LockedFile}} ContentRecord */
/** @typedef {{disposition: {kind: 'addition'}, output: {sha256: string, mode: '100644'}}} AdditionRecord */
/** @typedef {{name: string, description: string, disabled: boolean, body: string, text: string, destination: string}} Skill */
/** @typedef {{bySource: Map<string, ContentRecord>, byDestination: Map<string, ContentRecord | AdditionRecord>, bySkillName: Map<string, Skill>, byAgentName: Map<string, import('../extensions/subagent/agents.ts').AgentDefinition>}} ContentInventory */

/** Skill scripts are code: they may be executable, and the instruction-prose checks do not read them. @param {string} destination */
const isScript = (destination) => /^(?:additions\/)?skills\/[^/]+\/scripts\//u.test(destination);

/** Pi-owned files ship from `additions/` as written, and sync never touches them. Strip that prefix so they follow the same rules as generated files. @param {string} destination */
const withinRoot = (destination) => destination.replace(/^additions\//u, '');

/** @param {ContentRecord | AdditionRecord} record */
export const recordOutput = (record) => ('output' in record ? record.output : record.locked.output);

/** @param {unknown} value @returns {Record<string, unknown>} */
function object(value) {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'Expected an object');
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {string} text @param {string} destination @returns {Skill} */
export function parseSkill(text, destination) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  assert.ok(match, `Missing YAML frontmatter: ${destination}`);
  const document = parseDocument(/** @type {string} */ (match[1]), { uniqueKeys: true, strict: true });
  assert.equal(
    document.errors.length + document.warnings.length,
    0,
    `Invalid YAML: ${destination}: ${[...document.errors, ...document.warnings].join('; ')}`,
  );
  const frontmatter = object(document.toJS({ maxAliasCount: 0 }));
  const allowed = new Set([
    'name',
    'description',
    'disable-model-invocation',
    'license',
    'compatibility',
    'metadata',
    'allowed-tools',
  ]);
  for (const key of Object.keys(frontmatter)) assert.ok(allowed.has(key), `Unsupported Pi field: ${key}`);
  const { name, description } = frontmatter;
  assert.ok(
    typeof name === 'string' && name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name),
    `Invalid skill name: ${destination}`,
  );
  assert.ok(
    typeof description === 'string' && description.trim().length > 0 && description.length <= 1024,
    `Invalid skill description: ${destination}`,
  );
  assert.ok(
    frontmatter['disable-model-invocation'] === undefined ||
      typeof frontmatter['disable-model-invocation'] === 'boolean',
    `Invalid invocation flag: ${destination}`,
  );
  for (const key of ['license', 'compatibility', 'allowed-tools']) {
    if (frontmatter[key] !== undefined)
      assert.ok(typeof frontmatter[key] === 'string' && frontmatter[key].trim(), `Invalid ${key}: ${destination}`);
  }
  if (typeof frontmatter.compatibility === 'string')
    assert.ok(frontmatter.compatibility.length <= 500, 'Compatibility exceeds 500 characters');
  if (frontmatter.metadata !== undefined) {
    for (const value of Object.values(object(frontmatter.metadata)))
      assert.equal(typeof value, 'string', 'Metadata values must be strings');
  }
  return {
    name,
    description,
    disabled: frontmatter['disable-model-invocation'] === true,
    body: text.slice(match[0].length).trim(),
    text,
    destination,
  };
}

/** @param {unknown} rawManifest @param {unknown} rawLock @returns {ContentInventory} */
export function contentInventory(rawManifest, rawLock) {
  const manifest = parseManifest(rawManifest);
  const lock = parseLock(rawLock);
  assert.equal(manifest.repository, lock.repository, 'Repository mismatch');
  assert.equal(manifest.sourceRoot, lock.sourceRoot, 'Source root mismatch');
  const locked = new Map(lock.files.map((entry) => [entry.source, entry]));
  assert.equal(locked.size, manifest.files.length, 'Lock membership differs');
  /** @type {ContentInventory} */
  const inventory = { bySource: new Map(), byDestination: new Map(), bySkillName: new Map(), byAgentName: new Map() };
  for (const disposition of manifest.files) {
    const entry = locked.get(disposition.source);
    assert.ok(entry, `Missing locked source: ${disposition.source}`);
    const record = { disposition, locked: entry };
    inventory.bySource.set(disposition.source, record);
    if (disposition.kind === 'omit') {
      assert.equal(entry.output, null, 'Omission has output');
      assert.equal(entry.adaptationSha256, null, 'Omission has adaptation');
      continue;
    }
    assert.ok(
      disposition.kind === 'copy' || disposition.kind === 'transform' || disposition.kind === 'replace',
      'Content supports only copy, transform, replace, and omit',
    );
    assert.ok(
      /^skills\/[^/]+\/(?:SKILL\.md|(?:references|playbooks|scripts)\/.+)$/u.test(disposition.destination) ||
        disposition.destination === 'skills/poteto-mode/worker.md' ||
        /^agents\/(?:comment-sicko|poteto-agent)\.md$/u.test(disposition.destination),
      `Unsupported content destination: ${disposition.destination}`,
    );
    assert.ok(entry.output, `Missing locked output: ${disposition.source}`);
    assert.equal(entry.output.destination, disposition.destination, 'Locked destination differs');
    assert.ok(entry.output.mode === '100644' || isScript(disposition.destination), 'Content must not be executable');
    assert.equal(entry.mode, entry.output.mode, 'Source and output modes differ');
    if (disposition.kind === 'transform') {
      assert.equal(disposition.expectedBlob, entry.blob, 'Transform preimage differs');
      assert.equal(entry.adaptationSha256, transformDigest(disposition.transforms), 'Transform digest differs');
    } else if (disposition.kind === 'replace') {
      assert.equal(disposition.expectedBlob, entry.blob, 'Replacement preimage differs');
      assert.equal(entry.adaptationSha256, entry.output.sha256, 'Replacement digest differs');
    } else assert.equal(entry.adaptationSha256, null, 'Copy has adaptation');
    inventory.byDestination.set(disposition.destination, record);
  }
  return inventory;
}

/** @param {string} root @param {ContentInventory} inventory */
async function addAdditions(root, inventory) {
  const files = await fileInventory(root, ['additions'], inventory);
  for (const [destination, bytes] of files) {
    assert.ok(
      /^additions\/(?:agents\/[^/]+\.md|skills\/[^/]+\/(?:SKILL\.md|references\/[^/]+\.md|scripts\/[^/]+))$/u.test(
        destination,
      ),
      `Unsupported addition path: ${destination}`,
    );
    inventory.byDestination.set(destination, {
      disposition: { kind: 'addition' },
      output: { sha256: sha256(bytes), mode: '100644' },
    });
  }
  return files;
}

// The Claude Code plugin in the interactive-subagents subtree runs this hook directly.
const executableExtensionFiles = new Set([
  'extensions/interactive-subagents/pi-extension/subagents/plugin/hooks/on-stop.sh',
]);

/** @param {ContentInventory | undefined} inventory @param {string} relative */
export function isExecutable(inventory, relative) {
  const record = inventory?.byDestination.get(relative);
  return (record !== undefined && recordOutput(record)?.mode === '100755') || executableExtensionFiles.has(relative);
}

/** @param {string} root @param {string[]} roots @param {ContentInventory} inventory */
async function fileInventory(root, roots, inventory) {
  assert.ok(
    (await lstat(root)).isDirectory() && !(await lstat(root)).isSymbolicLink(),
    'Root must be a real directory',
  );
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  /** @param {string} relative */
  async function walk(relative) {
    const filename = path.join(root, relative);
    let stat;
    try {
      stat = await lstat(filename);
    } catch (error) {
      if (object(error).code === 'ENOENT' && roots.includes(relative)) return;
      throw error;
    }
    assert.ok(!stat.isSymbolicLink(), `Symlink: ${relative}`);
    if (stat.isDirectory()) {
      for (const child of await readdir(filename)) await walk(`${relative}/${child}`);
    } else {
      assert.ok(stat.isFile(), `Special file: ${relative}`);
      assert.equal(
        stat.mode & 0o7777,
        isExecutable(inventory, relative) ? 0o755 : 0o644,
        `Unexpected file mode: ${relative}`,
      );
      files.set(relative, await readFile(filename));
    }
  }
  for (const relative of roots) await walk(relative);
  return files;
}

/** @param {ContentInventory} inventory */
function extensionFiles(inventory) {
  return inventory.byDestination.has('additions/agents/general-purpose.md')
    ? [
        'extensions/interactive-subagents/LICENSE',
        'extensions/interactive-subagents/README.md',
        'extensions/interactive-subagents/config.json.example',
        'extensions/interactive-subagents/package.json',
        'extensions/interactive-subagents/agents/claude-code.md',
        'extensions/interactive-subagents/agents/planner.md',
        'extensions/interactive-subagents/agents/reviewer.md',
        'extensions/interactive-subagents/agents/scout.md',
        'extensions/interactive-subagents/agents/visual-tester.md',
        'extensions/interactive-subagents/agents/worker.md',
        'extensions/interactive-subagents/pi-extension/subagents/activity.ts',
        'extensions/interactive-subagents/pi-extension/subagents/cmux-layout.ts',
        'extensions/interactive-subagents/pi-extension/subagents/cmux.ts',
        'extensions/interactive-subagents/pi-extension/subagents/config.ts',
        'extensions/interactive-subagents/pi-extension/subagents/evidence.ts',
        'extensions/interactive-subagents/pi-extension/subagents/headless.ts',
        'extensions/interactive-subagents/pi-extension/subagents/index.ts',
        'extensions/interactive-subagents/pi-extension/subagents/plan-skill.md',
        'extensions/interactive-subagents/pi-extension/subagents/plugin/.claude-plugin/plugin.json',
        'extensions/interactive-subagents/pi-extension/subagents/plugin/hooks/hooks.json',
        'extensions/interactive-subagents/pi-extension/subagents/plugin/hooks/on-stop.sh',
        'extensions/interactive-subagents/pi-extension/subagents/session.ts',
        'extensions/interactive-subagents/pi-extension/subagents/status.ts',
        'extensions/interactive-subagents/pi-extension/subagents/subagent-done.ts',
        'extensions/media/index.ts',
        'extensions/media/media.ts',
        'extensions/media/page.html',
        'extensions/media/server.ts',
        'extensions/profiles/config.ts',
        'extensions/profiles/index.ts',
        'extensions/pstack/bash-head-tail.ts',
        'extensions/pstack/codemode-images.ts',
        'extensions/pstack/dead-logins.ts',
        'extensions/pstack/export-session.ts',
        'extensions/pstack/image-budget.ts',
        'extensions/pstack/index.ts',
        'extensions/pstack/mask-credentials.ts',
        'extensions/pstack/mode.ts',
        'extensions/pstack/papercut-journal.ts',
        'extensions/pstack/papercut-list.ts',
        'extensions/pstack/papercut-model.ts',
        'extensions/pstack/papercut-observer.ts',
        'extensions/pstack/papercuts.ts',
        'extensions/pstack/read-close-matches.ts',
        'extensions/pstack/read-order.ts',
        'extensions/pstack/search-guard.ts',
        'extensions/pstack/todo.ts',
        'extensions/recap/index.ts',
        'extensions/recap/summary.ts',
        'extensions/shared/model.ts',
        'extensions/subagent/agents.ts',
        'extensions/subagent/model-config.ts',
        'extensions/title/index.ts',
        'extensions/title/naming.ts',
      ]
    : [];
}

/** @param {ContentInventory} inventory */
export function expectedPackFiles(inventory) {
  const guides = inventory.byDestination.has('skills/poteto-mode/SKILL.md')
    ? ['ADAPTATIONS.md', 'RELEASING.md', 'SYNCING.md', 'TESTING.md']
    : [];
  return [
    ...guides,
    'LICENSE',
    'README.md',
    'package.json',
    ...inventory.byDestination.keys(),
    ...extensionFiles(inventory),
  ].sort();
}

/** @param {unknown[]} actual @param {ContentInventory} inventory */
export function assertPackInventory(actual, inventory) {
  assert.deepEqual([...actual].sort(), expectedPackFiles(inventory), 'Packed file membership differs');
}

/** @param {unknown} rawPackage @param {ContentInventory} inventory */
export function assertPackageExposure(rawPackage, inventory) {
  const pkg = object(rawPackage);
  const pi = object(pkg.pi);
  assert.deepEqual(Object.keys(pi).sort(), ['extensions', 'prompts', 'skills', 'themes'], 'Unexpected Pi registration');
  const runtime = extensionFiles(inventory).length > 0;
  assert.deepEqual(
    pi.extensions,
    runtime
      ? [
          'extensions/pstack/index.ts',
          'extensions/profiles/index.ts',
          'extensions/title/index.ts',
          'extensions/recap/index.ts',
          'extensions/media/index.ts',
          'extensions/interactive-subagents/pi-extension/subagents/index.ts',
        ]
      : [],
    'Only package-owned extensions may register',
  );
  for (const key of ['prompts', 'themes']) assert.deepEqual(pi[key], [], `No ${key} may register`);
  assert.equal(
    pkg.dependencies,
    undefined,
    'No runtime dependencies: Pi supplies pi-coding-agent, pi-ai, pi-tui, and typebox',
  );
  if (runtime)
    assert.deepEqual(pkg.peerDependencies, {
      '@earendil-works/pi-ai': '*',
      '@earendil-works/pi-coding-agent': '*',
      '@earendil-works/pi-tui': '*',
      typebox: '*',
    });
  assert.deepEqual(
    pi.skills,
    [...inventory.byDestination.keys()].filter((name) => name.endsWith('/SKILL.md')).sort(),
    'Pi skills must list each entrypoint explicitly',
  );
  assert.ok(Array.isArray(pkg.files), 'Package files must be explicit');
  assertPackInventory(pkg.files, inventory);
  for (const key of ['optionalDependencies', 'bundledDependencies', 'bundleDependencies', 'bin', 'main', 'exports']) {
    assert.equal(pkg[key], undefined, `No runtime registration: ${key}`);
  }
  if (pkg.scripts !== undefined) {
    const scripts = object(pkg.scripts);
    for (const key of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack'])
      assert.equal(scripts[key], undefined, `No package lifecycle hook: ${key}`);
  }
}

/** @param {string} text @param {string} filename @param {ContentInventory} inventory */
function dependencies(text, filename, inventory) {
  assert.ok(
    !/(?:\bsubagent_type\b|\brun_in_background\b|\bAskQuestion\b|\.cursor\/|\bcursor-agent\b|\bTask\s+(?:tool|subagent|call)\b|`Task`\s+(?:tool|call)|\breadonly`?\s*:\s*`?true\b)/u.test(
      text,
    ),
    `Unsupported Cursor mechanics: ${filename}`,
  );
  assert.ok(
    !/(?:\bsubagent\s*\(|\bpi\.(?:on|registerTool)\s*\(|\bcommand-approval\s+gate\b)/u.test(text),
    `Unavailable runtime or command-gate dependency: ${filename}`,
  );
  const sourceSkills = new Set(
    [...inventory.bySource.keys()].flatMap((source) => /^skills\/([^/]+)\/SKILL\.md$/u.exec(source)?.slice(1) ?? []),
  );
  for (const match of text.matchAll(/(?:^|[\s`(])\/(skill:)?([a-z0-9]+(?:-[a-z0-9]+)*)\b/gu)) {
    if (match[1])
      assert.ok(inventory.bySkillName.has(/** @type {string} */ (match[2])), `Missing skill dependency: ${match[2]}`);
    else assert.ok(!sourceSkills.has(/** @type {string} */ (match[2])), `Unadapted skill command: /${match[2]}`);
  }
  for (const match of text.matchAll(/\*\*([a-z0-9-]+)\*\*(?=[^.\n]*\bskills?\b)/gu)) {
    const name = /** @type {string} */ (match[1]);
    const skill =
      /\bprinciple skills?\b/u.test(
        /** @type {string} */ (text.slice((match.index ?? 0) + match[0].length).split(/[.\n]/u)[0]),
      ) && !name.startsWith('principle-')
        ? `principle-${name}`
        : name;
    assert.ok(inventory.bySkillName.has(skill), `Missing named skill dependency: ${skill}`);
  }
  const links = [...text.matchAll(/\[[^\]\n]*\]\(<?([^\s)>]+)>?(?:\s+"[^"\n]*")?\)/gu)].map((match) => match[1]);
  links.push(...[...text.matchAll(/^\s*\[[^\]\n]+\]:\s*<?([^\s>]+)>?/gmu)].map((match) => match[1]));
  const support = [
    ...text.matchAll(/`((?:(?:\.\.?\/)+(?:[^`\s]+)|(?:references|scripts|assets|playbooks)\/[^`\s]+))`/gu),
  ].map((match) => match[1]);
  for (const target of /** @type {string[]} */ ([...links, ...support])) {
    if (/^(?:https?:|mailto:|#)/u.test(target)) continue;
    const decoded = decodeURIComponent(/** @type {string} */ (target.split(/[?#]/u)[0]));
    assert.ok(!/^(?:\/|~|[a-z]+:)/iu.test(decoded) && !decoded.includes('\\'), `Non-relative local link: ${target}`);
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(filename), decoded));
    const template = new RegExp(
      `^${resolved
        .split(/<[^<>/]+>/u)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
        .join('[^/]+')}$`,
      'u',
    );
    const shipped = [...inventory.byDestination.keys(), 'LICENSE', 'README.md'].some((name) => template.test(name));
    assert.ok(shipped, `Missing local dependency: ${filename} -> ${target}`);
  }
  const agentPrompt = /^agents\/[^/]+\.md$/u.test(withinRoot(filename));
  assert.ok(
    agentPrompt || !text.includes('{{PSTACK_ROOT}}'),
    `Package root token outside an agent prompt: ${filename}`,
  );
  for (const match of text.matchAll(/\{\{PSTACK_ROOT\}\}\/([^\s`)'"]+)/gu)) {
    const ref = /** @type {string} */ (match[1]).replace(/[.,;:]+$/u, '');
    const shipped =
      inventory.byDestination.has(ref) ||
      (ref.endsWith('/') && [...inventory.byDestination.keys()].some((name) => name.startsWith(ref)));
    assert.ok(shipped, `Missing local dependency: ${filename} -> {{PSTACK_ROOT}}/${ref}`);
  }
}

/** @param {{root: string, manifest: unknown, lock: unknown}} options */
export async function checkContent({ root, manifest, lock }) {
  const inventory = contentInventory(manifest, lock);
  const generated = await fileInventory(root, ['skills', 'agents'], inventory);
  assert.deepEqual(
    [...generated.keys()].sort(),
    [...inventory.byDestination.keys()].sort(),
    'Generated file membership differs',
  );
  const files = new Map([...generated, ...(await addAdditions(root, inventory))]);
  const descriptions = new Set();
  for (const [destination, record] of inventory.byDestination) {
    const bytes = files.get(destination);
    assert.ok(bytes);
    if ('locked' in record)
      assert.equal(sha256(bytes), record.locked.output?.sha256, `Generated hash differs: ${destination}`);
    if (withinRoot(destination).startsWith('agents/')) {
      const agent = parseAgent(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      assert.equal(withinRoot(destination), `agents/${agent.name}.md`, 'Agent name differs from destination');
      assert.ok(!inventory.byAgentName.has(agent.name), `Duplicate agent name: ${agent.name}`);
      inventory.byAgentName.set(agent.name, agent);
    }
    if (destination.endsWith('/SKILL.md')) {
      const skill = parseSkill(new TextDecoder('utf-8', { fatal: true }).decode(bytes), destination);
      assert.ok(!inventory.bySkillName.has(skill.name), `Duplicate skill name: ${skill.name}`);
      assert.ok(!descriptions.has(skill.description.trim()), `Duplicate skill description: ${skill.name}`);
      inventory.bySkillName.set(skill.name, skill);
      descriptions.add(skill.description.trim());
    }
  }
  for (const [filename, bytes] of files) {
    const skillDirectory = /^(?:additions\/)?skills\/[^/]+\//u.exec(filename)?.[0];
    if (skillDirectory) {
      const owner = `${skillDirectory}SKILL.md`;
      assert.ok(
        [...inventory.bySkillName.values()].some((skill) => skill.destination === owner),
        `Support file has no skill: ${filename}`,
      );
    }
    if (!isScript(filename)) dependencies(new TextDecoder('utf-8', { fatal: true }).decode(bytes), filename, inventory);
  }
  assertPackageExposure(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')), inventory);
  return inventory;
}

/** @param {string} root @param {ContentInventory} inventory */
export async function checkPackedContent(root, inventory) {
  const files = await fileInventory(root, await readdir(root), inventory);
  assertPackInventory([...files.keys()], inventory);
  assertPackageExposure(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')), inventory);
  for (const [name, record] of inventory.byDestination) {
    assert.equal(
      sha256(files.get(name) ?? Buffer.alloc(0)),
      recordOutput(record)?.sha256,
      `Packed bytes differ: ${name}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const root = process.cwd();
    const inventory = await checkContent({
      root,
      manifest: JSON.parse(await readFile('sync/manifest.json', 'utf8')),
      lock: JSON.parse(await readFile('sync/upstream.lock.json', 'utf8')),
    });
    /** @type {{files: {path: string}[]}[]} */
    const packed = parseJson(
      execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
        encoding: 'utf8',
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
      }),
    );
    assertPackInventory(
      /** @type {{ files: { path: string; }[]; }} */ (packed[0]).files.map((file) => file.path),
      inventory,
    );
    console.log(
      `${inventory.bySource.size} records, ${inventory.byDestination.size} files, ${inventory.bySkillName.size} skills, ${inventory.byAgentName.size} agents, ${extensionFiles(inventory).length ? 7 : 0} extensions`,
    );
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
}
