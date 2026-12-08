import { createProviderRegistry, type LanguageModel, type LanguageModelMiddleware } from "ai";

/** How big a model is, small to large. Set by hand: providers do not publish one. */
export const SIZES = ["small", "medium", "large"] as const;
export type Size = (typeof SIZES)[number];

/** What `createProviderRegistry` accepts as one provider: every AI SDK provider (`createGoogleGenerativeAI()` and the rest) fits. */
export type RegistryProvider = Parameters<typeof createProviderRegistry>[0][string];

/** The model id a provider's own `languageModel()` accepts, taken from the SDK's types. */
export type ModelIdOf<P> = P extends { languageModel(modelId: infer Id, ...rest: never[]): unknown } ? Id & string : string;

export interface ProviderConfig<P extends RegistryProvider = RegistryProvider> {
  /** True when the provider can serve a request (has a key). Called at most once per provider per resolve. */
  isConfigured: () => boolean;
  /** Builds the AI SDK provider. Called only when a model of this provider is resolved, so it reads its key when used. */
  create: () => P;
}

type ProviderMap = Record<string, ProviderConfig<RegistryProvider>>;

/** One catalog row. Its `id` is typed by its provider's SDK; extra fields (label, effort, ...) are kept and returned as written. */
export type ModelRow<Ps extends ProviderMap> = {
  [K in keyof Ps & string]: {
    /** Unprefixed id the client sends. */
    id: ModelIdOf<ReturnType<Ps[K]["create"]>>;
    provider: K;
    size: Size;
    /** Tokens a minute the provider's free tier allows for this row. A row without it is not limited. */
    tpm?: number;
  };
}[keyof Ps & string];

export interface RouterConfig<Ps extends ProviderMap, M extends readonly ModelRow<Ps>[]> {
  providers: Ps;
  /**
   * The catalog, in picker order. Ids are unique across providers, because the client sends the unprefixed id.
   * `size` is ignored for a named model. Only `"auto"` and the choice of failover rows use it.
   */
  models: M;
  /** Providers in the order they are tried when nothing else ranks them. Providers left out are appended in `providers` key order. Default: the keys of `providers`. */
  order?: readonly (keyof Ps & string)[];
  /** The model a new chat starts on when it is available. Default: the first available row. */
  defaultModel?: M[number]["id"];
  /** The host's own choice of default; wins over `defaultModel` when it names an available row. */
  hostDefault?: () => string | undefined;
  /**
   * The ids the host enables, or null for no restriction. Unknown ids are dropped. If none is known the restriction is
   * ignored (fail open on purpose: an empty picker is worse than an unrestricted one).
   */
  hostEnabled?: () => ReadonlySet<string> | null;
  /** What `availableIds()` lists when no provider is configured: `"none"` (default) or every catalog id (`"all"`, for a mock backend). */
  whenNoneConfigured?: "all" | "none";
  /** Tokens a minute a tool loop needs. A row with a lower `tpm` is the last resort on a tool turn. Default 12,000. */
  toolTurnMinTpm?: number;
  /** Applied to every model, in order. */
  middleware?: LanguageModelMiddleware[];
  /** Called when a tool turn starts on a row below `toolTurnMinTpm` and the app has no lean tool set. Default: console.warn. */
  onLowTpm?: (id: string, tpm: number) => void;
}

export class ModelNotAvailableError extends Error {
  constructor(requested: string) {
    super(`Model "${requested.slice(0, MAX_ECHOED_ID_LENGTH)}" is not available.`);
    this.name = "ModelNotAvailableError";
  }
}
const MAX_ECHOED_ID_LENGTH = 64;

/** The config given to `createRouter` is invalid. The message names the offending value. */
export class RouterConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouterConfigError";
  }
}

/** The id a client sends to let the router choose by size. Not a row of the catalog. */
export const AUTO_MODEL_ID = "auto";

/** Logs token usage once a stream finishes. Pass-through otherwise; not registered by default. */
export const logUsage: LanguageModelMiddleware = {
  wrapStream: async ({ doStream }) => {
    const { stream, ...rest } = await doStream();
    const logged = stream.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          if (chunk.type === "finish") {
            console.info("[usage]", { inputTokens: chunk.usage.inputTokens.total, outputTokens: chunk.usage.outputTokens.total });
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return { stream: logged, ...rest };
  },
};

function validateConfig(config: RouterConfig<ProviderMap, readonly ModelRow<ProviderMap>[]>): string[] {
  const providerNames = Object.keys(config.providers);
  for (const name of providerNames) {
    if (name.includes(":")) throw new RouterConfigError(`Provider name "${name}" contains ":", which the registry splits ids at.`);
  }
  if (config.models.length === 0) throw new RouterConfigError("The catalog has no models.");
  const providerOfId = new Map<string, string>();
  for (const row of config.models) {
    if (row.id === AUTO_MODEL_ID) throw new RouterConfigError(`Model id "${AUTO_MODEL_ID}" is reserved for automatic choice.`);
    if (!providerNames.includes(row.provider)) throw new RouterConfigError(`Model "${row.id}" names provider "${row.provider}", which is not in providers.`);
    const first = providerOfId.get(row.id);
    if (first !== undefined) throw new RouterConfigError(`Model id "${row.id}" appears twice, for providers "${first}" and "${row.provider}". Ids must be unique across the catalog.`);
    providerOfId.set(row.id, row.provider);
    if (!(SIZES as readonly string[]).includes(row.size)) throw new RouterConfigError(`Model "${row.id}" has size "${row.size}". Use one of ${SIZES.join(", ")}.`);
    if (row.tpm !== undefined && !(typeof row.tpm === "number" && Number.isFinite(row.tpm) && row.tpm > 0)) {
      throw new RouterConfigError(`Model "${row.id}" has tpm ${String(row.tpm)}. Use a positive finite number.`);
    }
  }
  const order = [...(config.order ?? [])] as string[];
  order.forEach((name, index) => {
    if (!providerNames.includes(name)) throw new RouterConfigError(`order names "${name}", which is not in providers.`);
    if (order.indexOf(name) !== index) throw new RouterConfigError(`order names "${name}" twice.`);
  });
  if (config.defaultModel !== undefined && !providerOfId.has(config.defaultModel)) {
    throw new RouterConfigError(`defaultModel "${config.defaultModel}" is not in the catalog.`);
  }
  return [...order, ...providerNames.filter((name) => !order.includes(name))];
}

export function createRouter<const Ps extends ProviderMap, const M extends readonly ModelRow<Ps>[]>(config: RouterConfig<Ps, M>) {
  type Id = M[number]["id"];
  type ProviderId = keyof Ps & string;
  type Resolved = { id: Id; provider: ProviderId; model: LanguageModel };

  const { providers, models, middleware = [], toolTurnMinTpm = 12_000, whenNoneConfigured = "none" } = config;
  const rows = models as readonly { id: Id; provider: ProviderId; size: Size; tpm?: number }[];
  const order = validateConfig(config as unknown as RouterConfig<ProviderMap, readonly ModelRow<ProviderMap>[]>) as ProviderId[];
  const ids = rows.map((row) => row.id);
  const rowOf = new Map(rows.map((row) => [row.id as string, row]));
  const allowed: ReadonlySet<string> = new Set(ids);

  const providerOf = (provider: ProviderId) => providers[provider] as ProviderConfig;

  const isAllowedModel = (id: string): id is Id => allowed.has(id);
  const isRequestableModel = (id: string) => id === AUTO_MODEL_ID || isAllowedModel(id);
  const isLowTpm = (id: Id) => (rowOf.get(id)?.tpm ?? Infinity) < toolTurnMinTpm;
  const rank = (id: Id) => SIZES.indexOf(rowOf.get(id)!.size);

  function enabledIds(): ReadonlySet<Id> | null {
    const raw = config.hostEnabled?.();
    if (!raw) return null;
    const known = [...raw].filter(isAllowedModel);
    return known.length > 0 ? new Set(known) : null;
  }

  /** Asks each provider `isConfigured` at most once, for as long as the returned function is used (one resolve). */
  function configuredCheck() {
    const cache = new Map<string, boolean>();
    return (provider: ProviderId) => {
      if (!cache.has(provider)) cache.set(provider, providerOf(provider).isConfigured());
      return cache.get(provider)!;
    };
  }

  /** The models whose provider has a key and that the host enables, in catalog order. With no provider configured: none, or every model under `whenNoneConfigured: "all"` (the mock backend). */
  function availableIds(has: (provider: ProviderId) => boolean = configuredCheck()): Id[] {
    if (!order.some(has)) return whenNoneConfigured === "all" ? [...ids] : [];
    const withKey = rows.filter((row) => has(row.provider)).map((row) => row.id);
    if (withKey.length === 0) return [];
    const enabled = enabledIds();
    const allowedHere = enabled ? withKey.filter((id) => enabled.has(id)) : withKey;
    return allowedHere.length > 0 ? allowedHere : withKey;
  }

  function defaultModelId(available: readonly Id[] = availableIds()): Id {
    return pickDefault(available);
  }

  function pickDefault(available: readonly Id[]): Id {
    const preferred = config.hostDefault?.();
    if (preferred !== undefined && isAllowedModel(preferred) && available.includes(preferred)) return preferred;
    const fallback = config.defaultModel;
    if (fallback !== undefined && available.includes(fallback)) return fallback;
    return available[0] ?? fallback ?? (ids[0] as Id);
  }

  function build(id: Id): Resolved {
    const provider = rowOf.get(id)!.provider;
    const registry = createProviderRegistry({ [provider]: providerOf(provider).create() }, { languageModelMiddleware: middleware });
    return { id, provider, model: registry.languageModel(`${provider}:${id}`) };
  }

  /**
   * The id a request is answered by. No id and `"auto"` mean the default model. An id the host disabled is requestable
   * on purpose and is answered by the default model too, so a selection a browser kept from before a setting change
   * does not error. An id outside the catalog throws.
   */
  function resolveModel(requested?: string, has?: (provider: ProviderId) => boolean): Resolved {
    if (requested === undefined || requested === AUTO_MODEL_ID) return build(pickDefault(availableIds(has)));
    if (!isAllowedModel(requested)) throw new ModelNotAvailableError(requested);
    const enabled = enabledIds();
    return build(enabled && !enabled.has(requested) ? pickDefault(availableIds(has)) : requested);
  }

  /** The provider's row nearest in size to `size`, a smaller one before a larger one, so a failover does not quietly cost more. */
  function nearestRow(provider: ProviderId, size: Size, enabled: ReadonlySet<Id> | null): Id | undefined {
    const want = SIZES.indexOf(size);
    return rows
      .filter((row) => row.provider === provider && (!enabled || enabled.has(row.id)))
      .map((row) => row.id)
      .sort((a, b) => Number(rank(a) > want) - Number(rank(b) > want) || Math.abs(rank(a) - want) - Math.abs(rank(b) - want))[0];
  }

  const lowTpmLast = (list: Id[], toolTurn: boolean) => (toolTurn ? [...list.filter((id) => !isLowTpm(id)), ...list.filter(isLowTpm)] : list);

  /** Only the first candidate: a low-tpm row later in the chain is the last resort and rarely serves. */
  function warnOnLowTpm(chain: Resolved[], toolTurn: boolean, hasLeanTools: boolean) {
    const first = chain[0];
    if (toolTurn && !hasLeanTools && first && isLowTpm(first.id)) {
      const tpm = rowOf.get(first.id)!.tpm!;
      (config.onLowTpm ?? ((id, limit) => console.warn(`chat: ${id} allows ${limit} tokens a minute, so a tool loop on it may be rate limited`)))(first.id, tpm);
    }
    return chain;
  }

  /**
   * The requested model first, always, so an unconfigured primary keeps its error path. Then one model per other
   * configured provider, the one nearest in size to the primary: the router switches providers, not models. A model
   * the host left out of `hostEnabled` is never in the chain; a request for one is answered by the default model.
   *
   * With `AUTO_MODEL_ID` and a `size`, no model is requested: each configured provider contributes its row nearest
   * that size, the closest first (ties in provider order).
   *
   * On a tool turn a row below `toolTurnMinTpm` moves to the end. A model the user asked for stays first.
   */
  function resolveChain(
    requested?: string,
    size: Size = "medium",
    { toolTurn = false, hasLeanTools = false }: { toolTurn?: boolean; hasLeanTools?: boolean } = {},
  ): Resolved[] {
    const enabled = enabledIds();
    const isConfigured = configuredCheck();
    const configured = order.filter(isConfigured);
    if (requested === AUTO_MODEL_ID) {
      const picked = configured.flatMap((provider) => nearestRow(provider, size, enabled) ?? []);
      const distance = (id: Id) => Math.abs(rank(id) - SIZES.indexOf(size));
      picked.sort((a, b) => distance(a) - distance(b)); // stable: ties keep provider order
      const list = picked.length > 0 ? lowTpmLast(picked, toolTurn) : [undefined];
      return warnOnLowTpm(list.map((id) => resolveModel(id, isConfigured)), toolTurn, hasLeanTools);
    }
    const primary = resolveModel(requested, isConfigured);
    const next = order
      .filter((provider) => provider !== primary.provider && isConfigured(provider))
      .flatMap((provider) => nearestRow(provider, rowOf.get(primary.id)!.size, enabled) ?? []);
    return warnOnLowTpm([primary, ...lowTpmLast(next, toolTurn).map((id) => build(id))], toolTurn, hasLeanTools);
  }

  return { models, ids, isAllowedModel, isRequestableModel, isLowTpm, availableIds, defaultModelId, resolveModel, resolveChain, AUTO_MODEL_ID };
}

export type Router<Ps extends ProviderMap, M extends readonly ModelRow<Ps>[]> = ReturnType<typeof createRouter<Ps, M>>;
