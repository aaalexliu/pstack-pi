import { existsSync } from 'node:fs';
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  exportProfile,
  launchProfile,
  loadProfileConfig,
  profileAuthPath,
  profileStatus,
  profileStatusKey,
  profileVariable,
  selectProfile,
  type Profile,
} from './config.ts';

type Options = { signal?: AbortSignal };
type Credential = { type: string; [key: string]: unknown };
type Modify = (current: Credential | undefined) => Promise<Credential | undefined>;

export interface CredentialStore {
  read(providerId: string, options?: Options): Promise<Credential | undefined>;
  list(options?: Options): Promise<readonly { providerId: string; type: string }[]>;
  modify(providerId: string, fn: Modify, options?: Options): Promise<Credential | undefined>;
  delete(providerId: string, options?: Options): Promise<void>;
}

interface ProfileFile {
  existing(): CredentialStore | undefined;
  open(): CredentialStore;
}

const baseStoreKey = Symbol.for('pstack-pi.profiles.base-store');

type RoutedStore = CredentialStore & { [baseStoreKey]?: CredentialStore };

export function routeCredentials(
  base: CredentialStore,
  profile: ProfileFile,
  owned: ReadonlySet<string>,
  pairBaseUrl: (providerId: string, ownLogin: boolean) => void = () => {},
): CredentialStore {
  const routed: RoutedStore = {
    async read(providerId, options) {
      if (!owned.has(providerId)) return base.read(providerId, options);
      const own = await profile.existing()?.read(providerId, options);
      pairBaseUrl(providerId, own !== undefined);
      return own ?? base.read(providerId, options);
    },
    async list(options) {
      const entries = new Map((await base.list(options)).map((entry) => [entry.providerId, entry]));
      for (const entry of (await profile.existing()?.list(options)) ?? []) {
        if (owned.has(entry.providerId)) entries.set(entry.providerId, entry);
      }
      return [...entries.values()];
    },
    async modify(providerId, fn, options) {
      if (!owned.has(providerId)) return base.modify(providerId, fn, options);
      let declined = false;
      const result = await profile.open().modify(
        providerId,
        async (current) => {
          if (current) return fn(current);
          const next = await fn(undefined);
          declined = next === undefined;
          return next;
        },
        options,
      );
      pairBaseUrl(providerId, !declined && result !== undefined);
      return declined ? base.modify(providerId, fn, options) : result;
    },
    async delete(providerId, options) {
      if (!owned.has(providerId)) return base.delete(providerId, options);
      await profile.existing()?.delete(providerId, options);
      pairBaseUrl(providerId, false);
    },
  };
  routed[baseStoreKey] = base;
  return routed;
}

export function baseStore(store: CredentialStore): CredentialStore {
  return (store as RoutedStore)[baseStoreKey] ?? store;
}

type StoreFactory = { create(path: string): CredentialStore };

export function profileFile(path: string, factory: StoreFactory): ProfileFile {
  let store: CredentialStore | undefined;
  return {
    existing: () => store ?? (existsSync(path) ? (store = factory.create(path)) : undefined),
    open: () => (store ??= factory.create(path)),
  };
}

type RuntimeCredentials = { store: CredentialStore };

function runtimeCredentials(ctx: ExtensionContext): RuntimeCredentials | undefined {
  const credentials = (ctx.modelRegistry as unknown as { runtime?: { credentials?: Partial<RuntimeCredentials> } })
    .runtime?.credentials;
  const store = credentials?.store;
  if (!store || typeof store.read !== 'function' || typeof store.modify !== 'function') return undefined;
  return credentials as RuntimeCredentials;
}

function storeFactory(store: CredentialStore): StoreFactory | undefined {
  const factory = (store as { constructor?: Partial<StoreFactory> }).constructor;
  return typeof factory?.create === 'function' ? (factory as StoreFactory) : undefined;
}

export default function profiles(pi: ExtensionAPI): void {
  const inherited = launchProfile();
  let installed:
    { credentials: RuntimeCredentials; base: CredentialStore; profile: Profile; file: ProfileFile } | undefined;
  const providersOnProfileUrl = new Set<string>();
  const release = (provider: string) => {
    if (providersOnProfileUrl.delete(provider)) pi.unregisterProvider(provider);
  };

  const uninstall = (ctx?: ExtensionContext) => {
    syncBaseUrls = async () => {};
    for (const provider of providersOnProfileUrl) release(provider);
    if (installed) installed.credentials.store = installed.base;
    installed = undefined;
    if (ctx?.hasUI) ctx.ui.setStatus(profileStatusKey, undefined);
  };

  let syncBaseUrls = async () => {};

  const showStatus = async (ctx: ExtensionContext, provider = ctx.model?.provider) => {
    if (!installed || !ctx.hasUI) return;
    const { profile, file } = installed;
    const ownLogin =
      provider !== undefined &&
      profile.providers.includes(provider) &&
      (await file.existing()?.read(provider)) !== undefined;
    ctx.ui.setStatus(profileStatusKey, profileStatus(profile, provider, ownLogin));
  };

  pi.on('session_start', async (_event, ctx) => {
    uninstall(ctx);
    const agentDir = getAgentDir();
    const config = loadProfileConfig(agentDir);
    const notify = (message: string) => {
      if (ctx.hasUI) ctx.ui.notify(`[profiles] ${message}`, 'warning');
    };
    if (config.error) notify(`ignoring ${agentDir}/pstack-pi/profiles.json: ${config.error}`);
    if (config.profiles.length === 0) {
      const inheritedNamesNoProfile = process.env[profileVariable] !== undefined;
      if (inheritedNamesNoProfile) exportProfile({ profile: undefined, source: 'none' });
      return;
    }
    const selection = selectProfile(config, ctx.cwd, inherited);
    if (selection.warning) notify(selection.warning);
    exportProfile(selection);
    const { profile } = selection;
    if (!profile) return;

    const credentials = runtimeCredentials(ctx);
    const base = credentials && baseStore(credentials.store);
    const factory = base && storeFactory(base);
    if (!credentials || !base || !factory) {
      notify('this Pi version does not expose its credential store; every session uses the default logins');
      return;
    }
    const file = profileFile(profileAuthPath(agentDir, profile.name), factory);
    const pairBaseUrl = (provider: string, ownLogin: boolean) => {
      const baseUrl = profile.baseUrls[provider];
      if (baseUrl === undefined) return;
      if (!ownLogin) return release(provider);
      if (providersOnProfileUrl.has(provider)) return;
      pi.registerProvider(provider, { baseUrl });
      providersOnProfileUrl.add(provider);
    };
    credentials.store = routeCredentials(base, file, new Set(profile.providers), pairBaseUrl);
    installed = { credentials, base, profile, file };
    syncBaseUrls = async () => {
      for (const provider of Object.keys(profile.baseUrls))
        pairBaseUrl(provider, (await file.existing()?.read(provider)) !== undefined);
    };
    await syncBaseUrls();
    for (const [provider, baseUrl] of Object.entries(profile.baseUrls)) {
      if (!providersOnProfileUrl.has(provider))
        notify(
          `profile ${profile.name} has no ${provider} login, so ${provider} goes direct with the default login; run /login here to use ${baseUrl}`,
        );
    }
    await ctx.modelRegistry.refresh({ allowNetwork: false, providers: profile.providers });
    await showStatus(ctx);
  });

  const repairStaleBaseUrl = (model: ExtensionContext['model']) => {
    const baseUrl = model && installed?.profile.baseUrls[model.provider];
    if (model && baseUrl !== undefined && providersOnProfileUrl.has(model.provider) && model.baseUrl !== baseUrl)
      pi.registerProvider(model.provider, { baseUrl });
  };

  pi.on('turn_start', async (_event, ctx) => {
    if (installed) await syncBaseUrls();
    repairStaleBaseUrl(ctx.model);
    await showStatus(ctx);
  });
  pi.on('model_select', async (event, ctx) => {
    repairStaleBaseUrl(event.model);
    await showStatus(ctx, event.model.provider);
  });
  pi.on('session_shutdown', () => uninstall());
}
