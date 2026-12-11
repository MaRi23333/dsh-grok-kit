import z from "@deepseek-ai/schemastery";
import { HarnessError } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { Api, AssistantMessage, AssistantMessageEvent, AuthInteraction, Credential, CredentialInfo, CredentialStore, Model, MutableModels, OAuthCredential, Provider } from "@earendil-works/pi-ai";
import { Context } from "@deepseek-ai/cordis";
import { AttachmentStore, FileAttachmentRef, ImageMediaType } from "@deepseek-ai/dsh-attachment";
declare const XAI_MODELS_URL = "https://api.x.ai/v1/models";
type CatalogSource = 'live' | 'cache' | 'fallback';
/**
 * Hand-written grok-4.6 descriptor kept as the authoring template for
 * mainline ids: live ids that pi-ai's installed xai.json does not ship yet
 * inherit these xhigh / 500k settings unless an exact entry exists.
 * `asHarnessModels` rewrites `provider` to the harness route.
 */
declare const GROK_46_MODEL: Model<'openai-responses'>;
/** Pull model ids from an OpenAI-shaped or gateway-shaped listing body. */
declare function extractModelIds(body: unknown): string[];
/**
 * Composer / Settings picker filter: only mainline Grok chat models.
 * A mainline id is a plain `<major>[.<minor>]` version (grok-4.5, grok-4.6,
 * future grok-4.7 / grok-5, …); the allowlist keeps known ids explicit.
 * Variants — grok-build-0.1, grok-code-fast, Imagine / video / embedding /
 * TTS — are hidden from BOTH the composer and the Settings list, so the
 * picker stays a Grok-chat-model selector.
 */
declare function isComposerChatModel(id: string): boolean;
declare function catalogModels(baseline?: readonly Model<Api>[]): readonly Model<Api>[];
/** Turn a live id into a pi-ai model, inheriting catalog metadata when possible. */
declare function materializeLiveModel(id: string, catalog?: readonly Model<Api>[]): Model<Api>;
/**
 * If `liveIds` is missing or empty, serve the installed catalog.
 * Otherwise serve only the live ids, each materialized against the catalog.
 * Non-chat ids (Imagine / video / embedding / TTS) are dropped in both cases.
 */
declare function mergeLiveCatalog(catalog: readonly Model<Api>[], liveIds: readonly string[] | undefined): Model<Api>[];
declare function preferredXaiOAuthModelFrom(models: readonly {
  id: string;
}[]): string;
/** Drop non-chat ids from a saved picker selection. Empty → undefined (caller falls back). */
declare function filterSelectedChatModelIds(ids: readonly string[]): string[] | undefined;
/** Fetch the account-visible model ids. Throws a secret-free error on failure. */
declare function fetchLiveModelIds(accessToken: string, signal?: AbortSignal): Promise<string[]>;
/** OAuth-only token source shared by search, chat 401 retry, and Imagine. */
interface XaiOAuthTokenSource {
  /** Cheap local availability check. Must not refresh or make network calls. */
  available(): boolean;
  /** Local, non-secret account partition. Missing identity must fail closed for durable tasks. */
  identity?(): Promise<string | undefined>;
  /** Resolve a current OAuth bearer. Implementations may refresh an expired token under their existing lock. */
  resolve(signal?: AbortSignal, expectedIdentity?: string): Promise<string | undefined>;
  /** Force-refresh after a server-side 401. Must stay OAuth-only and serialize refresh-token rotation. */
  refresh?(rejectedAccessToken: string, signal?: AbortSignal, expectedIdentity?: string): Promise<string | undefined>;
}
/**
 * Build a token source that is OAuth-only by construction, including forced
 * refresh after a server-side 401. In-process refreshes for the same rejected
 * bearer coalesce onto one `oauth.refresh` call.
 */
declare function createXaiOAuthSearchTokenSource(session: XaiOAuthSession): XaiOAuthTokenSource;
/**
 * Client-side bookkeeping for xAI stateful Responses (store + previous_response_id).
 * Fingerprints are hashes of client-originated input items; the search corpus
 * itself never lives here.
 * @module dsh-grok-kit/response-chain
 */
interface ResponseChainRecord {
  responseId: string;
  fingerprints: string[];
  model: string;
  updatedAt: number;
  /** Only `stop` may continue. `toolUse` means DSH will send tool results next. */
  stopReason: string;
  /** Search mode of this exact response, used to reset continuation on mode changes. */
  backendSearch?: boolean;
}
interface ResponseChainStore {
  get(sessionId: string): ResponseChainRecord | undefined;
  set(sessionId: string, record: ResponseChainRecord): void;
  delete(sessionId: string): void;
}
declare function isToolOutputInputItem(item: unknown): boolean;
declare function isUserInputItem(item: unknown): boolean;
/** User / system messages and local tool results — not model output. */
declare function isClientOriginatedInputItem(item: unknown): boolean;
declare function extractClientInputItems(input: unknown): unknown[];
declare function fingerprintInputItem(item: unknown): string;
declare function clientInputDelta(previousFingerprints: readonly string[], currentItems: readonly unknown[]): {
  kind: 'reset';
} | {
  kind: 'delta';
  items: unknown[];
};
declare function applyStatefulContinuation(payload: Record<string, unknown>, options: {
  sessionId: string;
  modelId: string;
  store: ResponseChainStore;
  forceFullReplay?: boolean;
}): {
  payload: Record<string, unknown>;
  fingerprints: string[];
  usedPrevious: boolean;
};
/** File-backed chain store. Writes are fire-and-forget after the in-memory map updates. */
declare function createFileResponseChainStore(dshHome?: string): ResponseChainStore;
declare function createMemoryResponseChainStore(initial?: Record<string, ResponseChainRecord>): ResponseChainStore;
declare const XAI_SERVER_X_SEARCH_REJECT_NAMES: readonly ["x_keyword_search", "x_semantic_search", "x_user_search", "x_thread_fetch"];
/**
 * Function tools that collide with xAI built-in server-side tool names.
 * Live OAuth probe 2026-08-24: `{type:function,name:"web_search"}` +
 * `{type:"web_search"}` → HTTP 400 `Duplicate tool names: web_search`.
 * Mixing a *different* function name with `{type:"web_search"}` is HTTP 200.
 */
declare const XAI_BUILTIN_SEARCH_FUNCTION_NAMES: readonly ["web_search", "x_search", "grok_web_search"];
interface XaiResponsesWrapOptions {
  backendSearch: boolean;
  /** Undefined preserves the provider default; false explicitly overrides a global on. */
  resolveBackendSearch?: (sessionId: string) => boolean | undefined;
  /** Internal: this payload belongs to an explicitly bound session. */
  backendSearchOverride?: boolean;
  /** When true, wrap the event stream and retry once on HTTP 401. */
  retry401: boolean;
  tokenSource?: XaiOAuthTokenSource;
  /** Set by wrap from streamSimple options.reasoning === "off" before inner mapping. */
  skipDefaultHigh?: boolean;
  /**
   * store:true + previous_response_id with only new client items.
   * Omit / false keeps pi-ai's store:false full replay.
   */
  statefulResponses?: boolean;
  chainStore?: ResponseChainStore;
}
declare function isPreviousResponseError(event: AssistantMessageEvent): boolean;
/** Drop xAI custom_tool_call stubs so DSH does not start another step and reprint the answer. */
declare function stripRejectToolCalls(message: AssistantMessage): AssistantMessage;
declare function sanitizeRejectToolEvent(event: AssistantMessageEvent): AssistantMessageEvent | undefined;
/**
 * Mutate a Responses payload. Never returns undefined (pi-ai only replaces
 * params when onPayload's result is defined). Completions models get the
 * same object reference back.
 */
declare function applyXaiResponsesPayload(payload: unknown, model: Pick<Model<Api>, 'api'>, options: XaiResponsesWrapOptions): unknown;
/** Wrap a provider's stream / streamSimple. Outer 401 retry, inner onPayload. */
declare function wrapXaiResponsesProvider(provider: Provider, options: XaiResponsesWrapOptions): Provider;
/** Resolve the legacy dsh-owned OAuth document path. */
declare function xaiOAuthAuthPath(dshHome?: string): string;
/**
 * Live credential path: prefer ~/.grok/auth.json so dsh and Grok CLI share
 * one refresh-token rotation. Fall back to the legacy dsh file only when that
 * exists and the Grok file does not. New logins land in the Grok file.
 */
declare function resolveXaiOAuthStorePath(options?: {
  dshHome?: string;
  userHome?: string;
}): string;
/** Writer lock lives next to a dsh-owned path, never as ~/.grok/auth.json.lock. */
declare function lockPathForAuthFile(filename: string): string;
/** File-backed pi-ai store scoped to the single xAI provider. */
declare class XaiOAuthCredentialStore implements CredentialStore {
  readonly filename: string;
  /** Path whose `.lock` sibling serializes writers. Separate from Grok CLI. */
  readonly lockFilename: string;
  constructor(filename?: string);
  /** Whether this store reads/writes the Grok CLI document. */
  get sharedWithGrokCli(): boolean;
  private readText;
  private readCurrent;
  /**
   * Accept both provider spellings reading this one credential document: the
   * pi-ai provider id (`xai`) used by login/refresh, and the harness route id
   * (`xai-oauth`) under which the adapter's pi-ai collection resolves auth.
   */
  private owns;
  /** Cheap synchronous file-existence check; never refreshes or reads secrets. */
  exists(): boolean;
  read(providerId: string): Promise<Credential | undefined>;
  list(): Promise<readonly CredentialInfo[]>;
  /**
   * Run a read-modify-write under the cross-process writer lock.
   * Writer locking delegates to `@deepseek-ai/dsh-atomic-write`, which uses a
   * claim-file protocol to safely take over locks whose recorded holder process
   * has exited on the same host and PID namespace. Locks held by live processes,
   * unverified permissions, or malformed records remain fail-closed and fail
   * after the wait budget. That budget is a fixed 2s (dsh-atomic-write) and is
   * sized for pure file I/O: `fn` MUST NOT perform network work inside the lock.
   * Refresh-first-then-commit flows read + refresh outside and only run the
   * guarded compare-and-write here (see createXaiOAuthSearchTokenSource).
   * pi-ai's own OAuth refresh does run inside its `modify` call — host
   * behaviour, same as upstream dsh-xai; a single refresh round trip fits the
   * 2s deadline in practice.
   */
  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>): Promise<Credential | undefined>;
  delete(providerId: string): Promise<void>;
}
/** One process-local owner of the credential and the account model list. */
declare class XaiOAuthSession {
  readonly store: XaiOAuthCredentialStore;
  readonly models: MutableModels;
  wrapOptions: XaiResponsesWrapOptions;
  private readonly baseline;
  private liveIds;
  private selectedIds;
  private source;
  private listingError;
  private readonly cacheFile;
  private onCatalogChange;
  private cachedProvider;
  private readonly catalogRetryDelaysMs;
  private catalogRetryTimer;
  private catalogRetryAttempt;
  private disposed;
  /** Bumped on every refresh start, logout, and dispose so in-flight work cannot commit. */
  private catalogGeneration;
  private catalogInFlight;
  constructor(store?: XaiOAuthCredentialStore, onCatalogChange?: () => void, options?: {
    catalogRetryDelaysMs?: readonly number[];
  });
  setWrapOptions(next: XaiResponsesWrapOptions): void;
  private invalidateProvider;
  /**
   * Schedule the next background catalog retry after a failed refresh. Only
   * while a credential file exists — a logged-out store cannot succeed — and
   * with an unref'd timer so the CLI one-shots (bin.ts) still exit on time.
   * The retry reuses `refreshLiveCatalog`, so a transient lock timeout can be
   * retried after the lock is released or cleared. Writer locks delegate
   * exited-holder recovery to the official atomic-write protocol; live and
   * unverified locks remain fail-closed.
   */
  private scheduleCatalogRetry;
  /** Cancel a pending retry and restart the backoff episode from zero. */
  private clearCatalogRetry;
  /** Stop background retries and invalidate every in-flight catalog refresh. */
  dispose(): void;
  /** Drop timers and in-flight fetches so their results cannot commit. */
  private invalidateInFlightCatalog;
  /** Secret-free listing diagnostic from the last refresh. */
  get catalogError(): string | undefined;
  get catalogSource(): CatalogSource;
  availableModels(): Model<Api>[];
  /** Unfiltered live ids (includes Imagine models used by grok_imagine). */
  liveModelIds(): readonly string[] | undefined;
  selectedModelIds(): string[] | undefined;
  visibleModels(): Model<Api>[];
  /** Provider whose id matches the harness route so PiAiAdapter can list models. */
  provider(): Provider;
  loadCachedCatalog(): Promise<void>;
  refreshLiveCatalog(signal?: AbortSignal): Promise<void>;
  setSelectedModels(ids: readonly string[]): Promise<void>;
  logout(): Promise<void>;
  private writeCache;
}
/** Prefer the newest mainline model (grok-4.7) the current list has. */
declare function preferredXaiOAuthModel(models?: readonly {
  id: string;
}[]): string;
/**
 * Create the SuperGrok adapter without a dsh fork.
 * The public pi-ai adapter owns streaming, tools, reasoning, and compaction;
 * this plugin supplies the OAuth credential store/config and an account model
 * list. `resolveApiKey` deliberately returns undefined: authentication goes
 * through the profile's pi-ai provider, whose oauth channel reads the same
 * credential store pi-ai itself refreshes under its own lock — one auth source
 * for chat, model listing, and the search tools.
 */
declare function createXaiOAuthAdapter(session: XaiOAuthSession, resolveAttachments: () => AttachmentStore | undefined): PiAiAdapter;
/** Non-secret login state shown by the launcher. */
interface XaiOAuthAuthStatus {
  authenticated: boolean;
  expiresAt?: Date;
}
/** Complete provider-native OAuth and persist the resulting credential. */
declare function loginXaiOAuth(interaction: AuthInteraction, store?: XaiOAuthCredentialStore): Promise<void>;
/** Copy ~/.grok/auth.json into the dsh store. Does not modify the Grok file. */
declare function importXaiOAuthFromGrok(store?: XaiOAuthCredentialStore, filename?: string): Promise<void>;
/** Remove the stored xAI OAuth credential. */
declare function logoutXaiOAuth(store?: XaiOAuthCredentialStore): Promise<void>;
/** Read non-secret login state without refreshing the token. */
declare function xaiOAuthAuthStatus(store?: XaiOAuthCredentialStore): Promise<XaiOAuthAuthStatus>;
/** Login then refresh the account model list when a session is available. */
declare function loginXaiOAuthSession(interaction: AuthInteraction, session: XaiOAuthSession): Promise<void>;
declare function importXaiOAuthSession(session: XaiOAuthSession, filename?: string): Promise<void>;
/**
 * Plugin-owned runtime options UI: persisted overrides for the optional
 * Config keys. Precedence per key: explicit stored value (settings page) >
 * Cordis config value > schema default. Keys left untouched keep following
 * the bundle/Cordis defaults — the file only holds deliberate choices.
 * @module dsh-grok-kit/options
 */
interface StoredPluginOptions {
  backendSearch?: boolean;
  nestedSearchTools?: boolean;
  statefulResponses?: boolean;
  imagineTool?: boolean;
  editTool?: boolean;
  videoTool?: boolean;
  mediaRiskAcknowledged?: boolean;
  videoModel?: string;
  videoMaxBytes?: number;
  searchModel?: string;
  searchMaxResults?: number;
  webSearchTimeoutMs?: number;
  xSearchTimeoutMs?: number;
}
type OptionValueSource = 'stored' | 'cordis' | 'default';
interface EffectivePluginOptions {
  backendSearch: boolean;
  nestedSearchTools: boolean;
  statefulResponses: boolean;
  imagineTool: boolean;
  editTool: boolean;
  videoTool: boolean;
  mediaRiskAcknowledged: boolean;
  videoModel: string;
  videoMaxBytes: number;
  searchModel: string;
  searchMaxResults: number;
  webSearchTimeoutMs: number;
  xSearchTimeoutMs: number;
}
interface PresentedPluginOptions {
  stored: StoredPluginOptions;
  effective: EffectivePluginOptions;
  sources: Record<keyof StoredPluginOptions, OptionValueSource>;
}
/**
 * Fail-closed parsing: unknown keys are dropped, wrong types are dropped,
 * out-of-range numbers are dropped. Never throws.
 */
declare function sanitizeStoredOptions(value: unknown): StoredPluginOptions;
declare function optionsPath(dshHome?: string): string;
/** Read the stored overrides; corrupt/missing files yield empty options. */
declare function readStoredOptions(): StoredPluginOptions;
/** Persist the whole overrides document (merge decisions happen in the UI). */
declare function writeStoredOptions(options: StoredPluginOptions): Promise<void>;
/** Apply stored overrides on top of the Cordis config (explicit keys win). */
declare function mergePluginOptions(config: Record<string, unknown>, stored: StoredPluginOptions): Record<string, unknown>;
/**
 * Values the settings page should show: stored override, else Cordis/profile,
 * else schema defaults (including nestedSearchTools = !backendSearch).
 */
declare function presentPluginOptions(cordis: Record<string, unknown>, stored: StoredPluginOptions): PresentedPluginOptions;
declare const XAI_OAUTH_AUTH_STATUS_PATH = "/plugins/dsh-grok-kit/auth/status";
declare const XAI_OAUTH_AUTH_LOGIN_PATH = "/plugins/dsh-grok-kit/auth/login";
declare const XAI_OAUTH_AUTH_IMPORT_PATH = "/plugins/dsh-grok-kit/auth/import";
declare const XAI_OAUTH_AUTH_LOGOUT_PATH = "/plugins/dsh-grok-kit/auth/logout";
declare const XAI_OAUTH_AUTH_MODELS_PATH = "/plugins/dsh-grok-kit/auth/models";
declare const XAI_OAUTH_AUTH_PROXY_PATH = "/plugins/dsh-grok-kit/auth/proxy";
declare const XAI_OAUTH_AUTH_OPTIONS_PATH = "/plugins/dsh-grok-kit/auth/options";
type XaiOAuthWebAuthStatus = {
  status: 'signed-out';
  grokImportAvailable: boolean;
  sharedGrokAuth: boolean;
} | {
  status: 'signing-in';
  url?: string;
  userCode?: string;
  grokImportAvailable: boolean;
  sharedGrokAuth: boolean;
} | {
  status: 'signed-in';
  models: string[];
  available: string[];
  selected: string[];
  catalogSource: CatalogSource;
  catalogError?: string;
  /** A failed reauthorization need not invalidate the saved account. */
  loginError?: string;
  grokImportAvailable: boolean;
  sharedGrokAuth: boolean;
} | {
  status: 'error';
  message: string;
  grokImportAvailable: boolean;
  sharedGrokAuth: boolean;
};
interface LoginChallenge {
  url: string;
  userCode?: string;
}
/** Register the plugin-owned OAuth routes when the Web server is composed. */
declare function registerXaiOAuthAuthRoutes(ctx: Context, session: XaiOAuthSession, cordisConfig?: Record<string, unknown>, onAccountChange?: () => void, onNetworkChange?: () => void): void;
/** Same client id pi-ai / Grok CLI use for the device-code grant. */
declare const GROK_XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
declare const GROK_XAI_SLOT_KEY = "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828";
interface GrokImportProbe {
  available: boolean;
  path: string;
}
/** Resolve the Grok CLI auth document. */
declare function grokAuthPath(home?: string): string;
/** True when `filename` is the Grok CLI auth document (`~/.grok/auth.json`). */
declare function isGrokAuthPath(filename: string): boolean;
/** True when the JSON is a Grok CLI multi-slot document, not the dsh v1 envelope. */
declare function isGrokAuthDocument(value: unknown): boolean;
/**
 * Write an OAuth credential back into a Grok CLI document, preserving every
 * unrelated slot and every extra field on the xAI slot (email, names, …).
 */
declare function writeGrokAuthDocument(existingText: string | undefined, credential: OAuthCredential): string;
/** Drop the xAI slot. Returns undefined when the document would be empty (caller should unlink). */
declare function removeGrokAuthSlot(existingText: string): string | undefined;
/** Parse a Grok CLI / generic OAuth document into a pi-ai credential. */
declare function parseGrokAuthDocument(text: string, filename: string): OAuthCredential;
/** Whether ~/.grok/auth.json exists and looks importable. Never returns secrets. */
declare function probeGrokAuth(filename?: string): Promise<GrokImportProbe>;
/** Copy Grok CLI tokens into the store. No-op write when the store already is that file. */
declare function importGrokAuth(store: XaiOAuthCredentialStore, filename?: string): Promise<OAuthCredential>;
/** pi-ai provider id used by login, refresh, and the credential store. */
declare const XAI_PI_PROVIDER = "xai";
/** Harness LLM route. Distinct from the catalog `xai` API-key route. */
declare const XAI_OAUTH_ROUTE = "xai-oauth";
/** Basename of the OAuth document inside the Harness home. */
declare const XAI_OAUTH_AUTH_FILENAME = ".xai-oauth-auth.json";
/** Preferred chat model when the live or installed catalog includes it. */
declare const PREFERRED_XAI_OAUTH_MODEL = "grok-4.7";
/** Fallback model when the installed pi-ai catalog has no grok-4.7. */
declare const DEFAULT_XAI_OAUTH_MODEL = "grok-4.5";
/** Provider idle ceiling used by the composite route. */
declare const XAI_OAUTH_STREAM_IDLE_TIMEOUT_MS = 300000;
declare const XAI_IMAGES_URL = "https://api.x.ai/v1/images/generations";
declare const DEFAULT_IMAGINE_MODEL = "grok-imagine-image-2.0";
declare function sniffImageMediaType(bytes: Uint8Array): ImageMediaType | undefined;
declare function imagineModelId(liveIds: readonly string[] | undefined): string;
interface GrokImagineOptions {
  tokens: XaiOAuthTokenSource;
  session: XaiOAuthSession;
  resolveAttachments: () => AttachmentStore | undefined;
  fetch?: typeof fetch;
  /** Current effective local media switch; checked for every new call. */
  enabled?: () => boolean;
}
declare function applyGrokImagineTool(ctx: Context, options: GrokImagineOptions): void;
interface GrokImagineEditOptions {
  tokens: XaiOAuthTokenSource;
  session: XaiOAuthSession;
  resolveAttachments: () => AttachmentStore | undefined;
  /** Pin the edit model; empty/undefined follows the live catalog. */
  editModel?: string;
  /** 1..5, clamped. */
  maxSourceImages?: number;
  /** Per-source byte cap. */
  maxImageBytes?: number;
  fetch?: typeof fetch;
  /** Current effective local media switch; checked for every new call. */
  enabled?: () => boolean;
}
/** Register grok_imagine_edit. Independent of imagineTool: either may be off. */
declare function applyGrokImagineEditTool(ctx: Context, options: GrokImagineEditOptions): void;
/** xAI image-edit endpoint (sibling of the generations endpoint in imagine.ts). */
declare const XAI_IMAGES_EDIT_URL = "https://api.x.ai/v1/images/edits";
/** Same default/fallback model choice as the generations path. */
declare const DEFAULT_EDIT_MODEL = "grok-imagine-image-2.0";
/** xAI supports n; we keep only the first returned image. */
declare const MAX_N = 4;
/** Media-type sniffing by magic bytes, restricted to edit-accepted formats. */
declare function sniffEditableImageMediaType(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | undefined;
/** File extension for a saved result. */
declare function extensionFor(mediaType: 'image/png' | 'image/jpeg' | 'image/webp'): string;
/**
 * Keep the save-path extension truthful about the returned media type.
 * xAI edit results are often JPEG while the caller asked for `.png` — writing
 * as-is would produce a mislabeled file other tools refuse to open. Only the
 * extension changes; directory and stem stay untouched.
 */
declare function alignExtension(target: string, mediaType: 'image/png' | 'image/jpeg' | 'image/webp'): {
  path: string;
  note?: string;
};
/** Canonical `data:image/<png|jpeg|webp>;base64,…` form. */
declare function normalizeDataImageUri(value: string): {
  url: string;
  origin: 'data-uri';
} | undefined;
interface EditAttachmentRef {
  attachmentId: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
  name?: string;
}
/**
 * Parse a session image handle into an attachment reference.
 *
 * Accepted shapes (everything the model actually sees):
 *   - full attachment JSON: `{"attachmentId":"sha256:…","mediaType":"image/png",…}`
 *   - handle-line fragment: `[Codex Connect image 1 … attachment={…}]`
 *   - labeled form: `attachmentId=sha256:…`
 *   - bare id: `sha256:…`
 *
 * Only a full reference carries `ref` — then the caller can use the attachment
 * service's `readImage` and let the store verify bytes; otherwise fall back to
 * reading the host object path by id.
 */
declare function parseAttachmentSpec(value: string): {
  attachmentId: string;
  ref?: EditAttachmentRef;
} | undefined;
interface ResolvedImageSource {
  url: string;
  origin: 'url' | 'data-uri' | 'attachment' | 'file';
  mediaType?: 'image/png' | 'image/jpeg' | 'image/webp';
  bytes?: number;
}
interface ResolveImageSourcesOptions {
  cwd?: string;
  maxBytes?: number;
  maxSourceImages?: number;
  readFile?: (path: string) => Promise<Uint8Array>;
  readAttachmentBytes?: (attachment: {
    attachmentId: string;
    ref?: EditAttachmentRef;
  }) => Promise<Uint8Array>;
}
/**
 * Resolve each caller-provided source into an xAI-ready `{ url }`.
 * Public http(s) URLs, data URIs, and local file paths (absolute or relative
 * to the session cwd) are supported, plus DSH session attachments.
 */
declare function resolveImageSources(specs: readonly string[], options?: ResolveImageSourcesOptions): Promise<ResolvedImageSource[]>;
interface EditRequestBodyInput {
  model?: string;
  prompt: string;
  images: readonly ResolvedImageSource[];
  n?: number;
  aspectRatio?: string;
  resolution?: string;
  responseFormat?: string;
}
/**
 * Build the /v1/images/edits request body.
 * One image uses `image`, several use `images` (mutually exclusive per xAI).
 */
declare function buildEditRequestBody(input: EditRequestBodyInput): Record<string, unknown>;
/** Take the first returned image and sniff its real type. */
declare function decodeFirstImage(parsed: {
  data?: Array<{
    b64_json?: string;
  }>;
}): {
  bytes: Uint8Array;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  returned: number;
};
/** Keep only the diagnostics-worthy fragment; never echo credentials. */
declare function safeDetail(text: unknown): string;
interface EditSaveResult {
  text?: string;
  attachmentId?: string;
  mediaType?: string;
  bytes?: number;
  width?: number;
  height?: number;
  name?: string;
  path?: string;
  note?: string;
}
interface RunImageEditOptions {
  tokens: XaiOAuthTokenSource;
  prompt: string;
  imageSpecs: readonly string[];
  cwd?: string;
  fetchImpl?: typeof fetch;
  save: (bytes: Uint8Array, mediaType: 'image/png' | 'image/jpeg' | 'image/webp', meta: {
    model: string;
    n: number;
    returned: number;
  }) => Promise<EditSaveResult>;
  signal?: AbortSignal;
  model?: string;
  n?: number;
  aspectRatio?: string;
  resolution?: string;
  maxSourceImages?: number;
  maxBytes?: number;
  readFile?: (path: string) => Promise<Uint8Array>;
  readAttachmentBytes?: ResolveImageSourcesOptions['readAttachmentBytes'];
  logger?: (message: string) => void;
}
/**
 * Run one image edit: parse sources → POST → decode → hand to `save`.
 *
 * The default fetch is the host-global one (already wrapped by dsh-grok-kit's
 * xAI proxy hook, which covers api.x.ai).
 */
declare function runImageEdit(options: RunImageEditOptions): Promise<EditSaveResult & {
  text: string;
  mediaType: string;
  bytes: number;
  model: string;
  sourceCount: number;
  requestBodyKeys: string[];
}>;
/** Remove token-like strings from an external OAuth diagnostic. */
declare function safeMessage(error: unknown): string;
/** Absolute path of the plugin-owned proxy setting file. */
declare function xaiProxyPath(dshHome?: string): string;
declare function readStoredProxyUrl(): string;
/** Legacy URL-only callers must not silently reset the compatibility choice. */
declare function writeStoredProxyUrl(url: string): Promise<void>;
/**
 * Point the xAI-only hook at a proxy URL; '' clears it (xAI goes direct too).
 * Invalid URLs are rejected and never throw — the plugin must not crash on a
 * bad stored/env value. Returns true when the value was applied.
 */
declare function setXaiProxyUrl(url: string): boolean;
/**
 * Install a transparent global-fetch hook that routes x.ai origins, the
 * exact official Grok billing host, and the exact GetGrokCreditsConfig path
 * through this plugin's ProxyAgent; every other request goes to the
 * original fetch untouched. Reference counted: every install returns its
 * OWN idempotent disposer, and the original fetch is restored only after
 * the LAST owner releases — and only if our wrapper is still installed
 * (a later component that replaced fetch after us is never clobbered).
 */
declare function installXaiFetchHook(): () => void;
/** Effective proxy URL: stored > config > env. Invalid/userinfo values resolve to ''. */
declare function resolveXaiProxyUrl(configUrl?: string): string;
/**
 * Apply the effective proxy URL (stored > config > env) to the already
 * installed hook. Callers own the hook lifecycle via installXaiFetchHook().
 * Returns the effective URL, '' when unset/invalid.
 */
declare function applyXaiProxy(configUrl?: string): string;
declare const XAI_SEARCH_TOOLS: readonly ["web_search", "x_search"];
type XaiSearchTool = typeof XAI_SEARCH_TOOLS[number];
declare const XAI_RESPONSES_URL = "https://api.x.ai/v1/responses";
/** OAuth-friendly Grok Build model; override via config `searchModel`. */
declare const DEFAULT_XAI_SEARCH_MODEL = "grok-build-0.1";
interface XaiOAuthSearchProviderOptions {
  model?: string;
  fetch?: typeof fetch;
}
interface XaiResponsesBody extends Record<string, unknown> {}
interface SearchSource {
  readonly url: string;
  readonly title?: string;
  readonly snippet?: string;
  readonly publishedAt?: string;
}
interface SearchResult {
  readonly content?: string;
  readonly sources: readonly SearchSource[];
  readonly truncated: boolean;
  /** xAI audit counters for one call (`server_side_tool_usage_details`). */
  readonly toolUsage?: Readonly<Record<string, number>>;
}
/** One already-validated search request. Filters map 1:1 onto the xAI tool payload. */
interface SearchRequest {
  readonly query: string;
  readonly allowedDomains?: readonly string[];
  readonly excludedDomains?: readonly string[];
  readonly allowedXHandles?: readonly string[];
  readonly excludedXHandles?: readonly string[];
  readonly fromDate?: string;
  readonly toDate?: string;
  readonly enableImageSearch?: boolean;
  readonly enableImageUnderstanding?: boolean;
  readonly enableVideoUnderstanding?: boolean;
}
/** Responses `include` values xAI actually accepts. `x_search_call.action.sources` is rejected with HTTP 400. */
declare function includeForSearchTool(tool: XaiSearchTool): readonly string[];
/**
 * Build the server-side tool object xAI expects. Only official filter keys
 * are forwarded; empty lists are omitted so a bare `{ type }` stays valid.
 */
declare function buildSearchToolPayload(tool: XaiSearchTool, request: SearchRequest): Record<string, unknown>;
/** Map an xAI Responses API envelope into DSH search result shape. */
declare function mapXaiSearchResponse(body: XaiResponsesBody): SearchResult;
declare class XaiOAuthSearchError extends HarnessError {}
/**
 * OAuth-only Grok search provider for one server-side xAI tool.
 * Deliberately NOT registered on `ctx.web`: tools call this class directly,
 * so the native `web_search` seam (provider selection) is never touched.
 */
declare class XaiOAuthSearchProvider {
  private readonly tokens;
  readonly tool: XaiSearchTool;
  readonly id: string;
  private readonly model;
  private readonly fetchImpl;
  constructor(tokens: XaiOAuthTokenSource, tool: XaiSearchTool, options?: XaiOAuthSearchProviderOptions);
  available(): boolean;
  private request;
  search(request: SearchRequest, signal?: AbortSignal): Promise<SearchResult>;
}
type VideoTaskState = 'pending' | 'downloading' | 'done' | 'failed' | 'interrupted' | 'submission-unknown';
/** Safe-to-JSON task summary: no tokens, no remote URLs, no request ids. */
interface VideoTaskResult {
  taskId: string;
  state: VideoTaskState;
  model: string;
  createdAt: string;
  updatedAt: string;
  prompt: string;
  duration?: number;
  resolution?: string;
  attachment?: FileAttachmentRef;
  error?: string;
  /** Late operation lost its local row to clear('all'); never resumable. */
  cleared?: true;
}
interface VideoCapabilityEvent {
  /** Identity captured by the originating operation, never the later active account. */
  identity: string;
  state: 'available' | 'restricted' | 'temporary-error';
  checkedAt: string;
  model: string;
  httpStatus?: number;
  message?: string;
}
interface VideoTaskManagerOptions {
  tokens: XaiOAuthTokenSource;
  resolveAttachments: () => AttachmentStore | undefined;
  /**
   * Stable OAuth account identity used to partition persisted tasks. Production
   * must supply it; without one every operation fails closed (list() returns []).
   */
  identity?: () => Promise<string | undefined>;
  fetch?: typeof fetch;
  /** Explicit store file; identities are still filtered per record. Default: DSH_HOME/dsh-grok-kit/. */
  storePath?: string;
  model?: string;
  maxVideoBytes?: number;
  onCapability?: (event: VideoCapabilityEvent) => void;
}
/** Optional caller-provided source-image context (the tool layer supplies the sandboxed host fs). */
interface VideoSourceContext {
  cwd?: string;
  readFile?: (path: string, signal?: AbortSignal) => Promise<Uint8Array>;
}
declare class VideoTaskManager {
  private readonly options;
  private readonly fetchImpl;
  private readonly model;
  private readonly maxVideoBytes;
  private readonly disposeController;
  private readonly polls;
  /**
   * Tasks removed by `clear('all')` in this process: a poll/resume already
   * waiting on the upstream must not resurrect a cleared row when it lands.
   * Only local writes are suppressed — the remote generation is never cancelled.
   * This is an in-process guard, not a cross-process tombstone: production
   * assembles one manager per process with per-identity store files, and a
   * restarted process has no in-memory polls whose late writes could land.
   * Brand-new submissions get fresh UUIDs, so a clear that runs before their
   * placeholder row is filed simply has nothing to remember for them.
   * Restart empties it, which is safe because in-memory polls die with the
   * process and a manual resume of a deleted row fails as an unknown task.
   */
  private readonly clearedTasks;
  /** Local token-free MP4 transfers that clear('all') may stop before commit. */
  private readonly localTransfers;
  private disposed;
  constructor(options: VideoTaskManagerOptions);
  /** Submit one image-to-video task. POSTs exactly once; never re-POSTs an unknown outcome. */
  generate(input: {
    prompt: string;
    image: string;
    duration?: number;
    resolution?: string;
  }, signal?: AbortSignal, source?: VideoSourceContext): Promise<VideoTaskResult>;
  /** One status poll (concurrent calls for one task merge into a single poll/download). */
  status(taskId: string, signal?: AbortSignal, expectedIdentity?: string): Promise<VideoTaskResult>;
  /** Resume is the same single-poll continuation as status (frozen contract). */
  resume(taskId: string, signal?: AbortSignal, expectedIdentity?: string): Promise<VideoTaskResult>;
  /** Local-only listing: reads the store, never the network. */
  list(expectedIdentity?: string): Promise<VideoTaskResult[]>;
  /**
   * Listing for the file-download route only: it also returns rows archived by
   * `clear('done')`, because their immutable MP4 attachments are still
   * referenced by existing session cards. It stays identity-partitioned and
   * re-checked like {@link list}, and must never back the visible panel.
   */
  listForDownload(expectedIdentity?: string): Promise<VideoTaskResult[]>;
  /**
   * Remove finished tasks (`scope: 'done'`) or every task of the signed-in
   * identity (`scope: 'all'`) from the local store. Only this account's
   * records are touched; the remote upstream is never contacted, and the
   * retention/cancel semantics of in-flight tasks are unchanged — clearing
   * `all` does not cancel a running generation or stop its billing.
   *
   * `done` archives the rows (panel-hidden but still downloadable); `all`
   * deletes them and suppresses later writes from in-flight operations.
   * Returns the number of records hidden or removed. Fails closed without a
   * stable identity.
   *
   * @param expectedIdentity identity captured by the route before the call;
   *   re-verified under the file lock before any mutation so an OAuth switch
   *   mid-request can never delete the new account's records. Legacy callers
   *   may omit it, in which case the identity is resolved here (fail closed).
   */
  clear(scope: 'done' | 'all', expectedIdentity?: string): Promise<number>;
  /**
   * Cancel local operations only. The remote generation is NOT cancelled and
   * may still complete and bill the account; persisted tasks stay for restart.
   */
  dispose(): Promise<void>;
  private assertNotDisposed;
  private optionalIdentity;
  /** Fail closed: without a stable account identity no task data may be touched. */
  private requireIdentity;
  /**
   * Re-check the identity; a mid-operation account switch (including a sign-out
   * that makes the active identity undefined) aborts the operation with a
   * conflict error so Web routes can answer 403 instead of a generic 500.
   */
  private assertIdentity;
  private emitCapability;
  private storeFileFor;
  /** Bounded, lock-free read of one identity's records (others' records are never returned). */
  private readRecordsFor;
  /** Best-effort pre-save check for clears committed by another manager. */
  private taskRecordExists;
  /** Order a paid dispatch against clear and retention, without waiting on xAI under the lock. */
  private dispatchSubmission;
  /**
   * Read-modify-write under the cross-process lock, with identity partitioning
   * and retention. Returns whether the row was actually written.
   *
   * `create` is only used for the pre-submit placeholder of a brand-new task id;
   * every later write is an `update`. For updates, the row must still exist on
   * disk under the lock: if `clear('all')` removed it after this operation read
   * its snapshot, the write is dropped instead of resurrecting the row. This
   * in-lock existence test is the authoritative tombstone and works across
   * processes, unlike the in-memory {@link clearedTasks} fast path.
   */
  private persistRecord;
  /**
   * Retention to {@link MAX_STORE_TASKS} rows. Active (visible) rows keep their
   * slots first; archived (Clear-finished) rows fill only the remaining budget
   * and are evicted before any active row, so hiding finished tasks can never
   * push out a still-pollable paid task. Within each group the newest updatedAt
   * wins, preserving the previous ordering for the all-active case.
   */
  private applyRetention;
  /** Persist a state transition and never report success for a removed row. */
  private persistUpdate;
  private clearedResult;
  private readAllRecords;
  private runStatus;
  /** Download the finished MP4 (token-free, allowlisted host, bounded, signature-checked) and store it. */
  private downloadCompleted;
  /** Best-effort interrupted mark used on cancellation paths (an identity switch just drops it). */
  private markInterruptedQuietly;
  private clearedKey;
  /** Remember a removed task so late in-flight writes cannot bring it back. */
  private rememberCleared;
}
interface GrokVideoToolOptions {
  manager: VideoTaskManager;
  /** Current effective local media switch, including calls from old cards. */
  enabled?: () => boolean;
}
/**
 * Register the three video tools. The manager is supplied by the host entry
 * (feature-flagged there); this layer only adapts tool IO.
 */
declare function applyGrokVideoTools(ctx: Context, options: GrokVideoToolOptions): void;
/** Features reported by the capabilities snapshot. */
type CapabilityFeatureId = 'video' | 'voice' | 'code' | 'image-generation';
/** What the plugin observed for one feature. */
interface CapabilityObservation {
  state: 'available' | 'restricted' | 'temporary-error';
  checkedAt: string;
  model: string;
  httpStatus?: number;
  message?: string;
}
/** One feature row in the snapshot. */
interface CapabilityFeatureState {
  id: CapabilityFeatureId;
  state: 'unverified' | 'available' | 'restricted' | 'temporary-error';
  checkedAt?: string;
  model?: string;
  httpStatus?: number;
  message?: string;
}
/** Legacy snapshot field; live account quota uses the independent quota route. */
interface CapabilityQuotaState {
  state: 'unavailable';
  message: string;
}
interface CapabilitySnapshot {
  features: CapabilityFeatureState[];
  quota: CapabilityQuotaState;
  videoEnabled: boolean;
}
/** Injectable clock: returns the ISO timestamp stored as `checkedAt`. */
type CapabilityClock = () => string;
/**
 * Process-local owner of the observed capability states. Records are memory
 * only (never persisted, never sent anywhere), and `reset()` drops them so
 * history does not survive a sign-out or a plugin reload.
 */
declare class CapabilityTracker {
  private readonly observations;
  private readonly clock;
  constructor(clock?: CapabilityClock);
  /** Record one observation. Only the video path calls this in the first version. */
  observe(feature: CapabilityFeatureId, event: {
    state: 'available' | 'restricted' | 'temporary-error';
    checkedAt: string;
    model: string;
    httpStatus?: number;
    message?: string;
  }): void;
  /** Drop every recorded observation (sign-out, dispose, tests). */
  reset(): void;
  /**
   * Build the Web-facing snapshot. `videoEnabled` gates the video row: with
   * the feature flag off, stale observations are not reported.
   */
  snapshot(videoEnabled: boolean): CapabilitySnapshot;
}
interface GrokCapabilityRouteOptions {
  tracker: CapabilityTracker;
  videoEnabled: boolean | (() => boolean);
  authenticated: () => Promise<boolean>;
  /** Optional for legacy callers; production supplies the stable OAuth partition. */
  identity?: () => Promise<string | undefined>;
  /** Local-only, already account-partitioned task summaries; never performs upstream probes. */
  tasks: (identity?: string) => Promise<unknown[]>;
  /** Queries/downloads one task already owned by the current account, never generates. */
  resume: (taskId: string, signal?: AbortSignal, identity?: string) => Promise<unknown>;
  /**
   * Removes finished (`scope: 'done'`) or all (`scope: 'all'`) tasks of the
   * signed-in identity from the local store; never contacts the upstream and
   * never touches another account's records. Returns the count removed.
   * For `done` the rows are archived (hidden, still downloadable), so the
   * returned count means "hidden or removed" depending on the scope.
   * The route-captured identity is passed through and re-verified under the
   * manager's file lock before any mutation, so an OAuth switch mid-request
   * cannot delete the newly active account's records.
   */
  clear: (scope: 'done' | 'all', identity?: string) => Promise<number>;
}
declare function registerGrokCapabilityRoutes(ctx: Context, options: GrokCapabilityRouteOptions): void;
/** Opt-in video defaults shared by host configuration and settings presentation. */
/** Browser-safe shared route contract; no host imports are needed by the client. */
declare const GROK_VIDEO_FILE_PATH = "/plugins/dsh-grok-kit/video/file";
declare const DEFAULT_VIDEO_MODEL = "grok-imagine-video-1.5";
declare const DEFAULT_VIDEO_MAX_BYTES: number;
interface DownloadTask {
  taskId: string;
  state: string;
  attachment?: FileAttachmentRef;
}
interface VideoFileRouteOptions {
  enabled: boolean | (() => boolean);
  identity: () => Promise<string | undefined>;
  tasks: (identity?: string) => Promise<readonly DownloadTask[]>;
  resolveAttachments: () => AttachmentStore | undefined;
  maxBytes?: number;
}
declare function registerGrokVideoFileRoute(ctx: Context, options: VideoFileRouteOptions): void;
/**
 * Writer-lock helpers. Supplementary plugin-level stale-lock recovery is
 * intentionally a no-op: any check-then-rename/rm on a path cannot bind
 * the inspected generation to the directory entry and risks moving a live
 * writer's lock (GROK-WRITER-LOCK-002). Store operations delegate cross-process
 * writer coordination and dead-PID reclamation to the official dsh-atomic-write
 * claim-file protocol; this extra rescue helper never mutates locks.
 * @module dsh-grok-kit/lock-rescue
 */
/** Extract the owner pid from a dsh-atomic-write lock (`${pid}\n` and nothing else). */
declare function parseLockPid(text: string): number | undefined;
/** Whether `pid` is running: `true` alive, `false` provably dead, `undefined` unknown. */
declare function isPidAlive(pid: number): boolean | undefined;
/**
 * Do not break writer locks from this supplementary rescue helper. Path-based
 * recovery cannot bind the inspected file generation to the directory entry,
 * so this helper never mutates `lockPath` or creates `.stale-*` siblings.
 * Routine writer coordination and dead-PID takeover are delegated to the
 * official atomic-write protocol in the store. Returns `undefined` always.
 */
declare function breakStaleWriterLock(_lockPath: string): Promise<number | undefined>;
/** Default upper bound on returned sources per call. */
declare const DEFAULT_SEARCH_MAX_RESULTS = 8;
/** Cooperative budget for `grok_web_search` (xAI web_search measured ~5-12s). */
declare const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 60000;
/** Cooperative budget for `x_search` (xAI x_search measured ~24-45s; docs advise >=120s). */
declare const DEFAULT_X_SEARCH_TIMEOUT_MS = 120000;
/** Validate model-facing `grok_web_search` args into a provider request. */
declare function parseGrokWebSearchArgs(args: unknown): SearchRequest;
/** Validate model-facing `x_search` args into a provider request. */
declare function parseXSearchArgs(args: unknown): SearchRequest;
/** Format a search result as one model-facing text block (web and X posts alike). */
declare function formatGrokSearchOutput(result: SearchResult): string;
interface GrokSearchToolOptions {
  web: XaiOAuthSearchProvider;
  x: XaiOAuthSearchProvider;
  maxResults: number;
  webTimeoutMs: number;
  xTimeoutMs: number;
  /** When true, add the backend-search prompt that demotes nested tools. */
  backendSearch?: boolean;
}
/**
 * Register `grok_web_search` and `x_search` plus their system-prompt guidance.
 * Both stay visible when the OAuth login is missing and fail with a clear
 * structured error at execution time — the standard dsh tool contract.
 */
declare function applyGrokSearchTools(ctx: Context, options: GrokSearchToolOptions): void;
/** Register execute-only reject tools. Callers must strip them from Responses params.tools. */
declare function applyXaiServerSearchRejectTools(ctx: Context): void;
/** Enforce the consumer-side source cap, mirroring the ctx.web seam contract. */
declare function capSources(result: SearchResult, maxResults: number): SearchResult;
/**
 * Stable Cordis plugin name. Deliberately UNIQUE vs the old dsh-xai bundle:
 * dsh-xai also inserts `id: llm-xai-oauth`, so sharing that id would make the
 * loader reject a profile that still has both installed. The LLM route id
 * below (`xai-oauth`) is what keeps saved model settings compatible.
 */
declare const name = "dsh-grok-kit";
/** LLM registry required before the subscription route can register. */
declare const inject: string[];
interface Config {
  /** Optional outbound HTTP/HTTPS proxy for xAI traffic, e.g. http://127.0.0.1:8080; '' = stored/env default. */
  proxyUrl?: string;
  /** Model used for nested xAI search. Defaults to grok-build-0.1. */
  searchModel?: string;
  /** Upper bound on sources returned by one search call. Defaults to 8. */
  searchMaxResults?: number;
  /** Cooperative budget (ms) for grok_web_search. Defaults to 60000. */
  webSearchTimeoutMs?: number;
  /** Cooperative budget (ms) for x_search. Defaults to 120000. */
  xSearchTimeoutMs?: number;
  /**
   * Mix server-side web_search / x_search into the main chat request.
   * Schema default is false; this bundle's composition is also false.
   */
  backendSearch?: boolean;
  /**
   * Register nested grok_web_search / x_search. No schema default: omit means
   * `!backendSearch` at apply() time.
   */
  nestedSearchTools?: boolean;
  /**
   * store:true + previous_response_id continuation. No schema default:
   * omit means false. Do not enable while DSH is still in a toolUse step.
   */
  statefulResponses?: boolean;
  /** Register grok_imagine after explicit media consent. Default false. */
  imagineTool?: boolean;
  /**
   * Register grok_imagine_edit (image-to-image over POST /v1/images/edits),
   * merged from the former dsh-grok-imagine-edit plugin. Default false;
   * independent advanced config; the settings page controls both image tools.
   */
  editTool?: boolean;
  /** Pin the edit model; '' follows the live catalog (grok-imagine-image-2.0, fallback grok-imagine-image). */
  editModel?: string;
  /** Per-request source-image cap for grok_imagine_edit. Defaults to 5 (xAI maximum). */
  editMaxSourceImages?: number;
  /** Per-source byte cap for grok_imagine_edit. Defaults to 20 MiB. */
  editMaxImageBytes?: number;
  /** Register video task tools. Opt-in only; generation consumes subscription usage. */
  videoTool?: boolean;
  /** Explicit local acknowledgement of the documented media risks; not official authorization. Default false. */
  mediaRiskAcknowledged?: boolean;
  /** Supported single-image video model. */
  videoModel?: string;
  /** Hard streamed download ceiling, defaults to 100 MiB. */
  videoMaxBytes?: number;
}
declare const Config: z<Config>;
/** Resolve nested-tool registration. `nestedSearchTools` omit stays undefined until here. */
declare function resolveNestedSearchTools(config: Config): {
  backendSearch: boolean;
  nestedSearchTools: boolean;
};
/** Opt-in only. Default off: DSH multi-step tool loops reprint search text if chained. */
declare function resolveStatefulResponses(config: Config): boolean;
/** Register the xai-oauth LLM route, OAuth routes, Imagine, and search wiring. */
declare function apply(ctx: Context, config: Config): void;
export { type CapabilityFeatureState, type CapabilityObservation, type CapabilitySnapshot, CapabilityTracker, type CatalogSource, Config, DEFAULT_EDIT_MODEL, DEFAULT_IMAGINE_MODEL, DEFAULT_SEARCH_MAX_RESULTS, DEFAULT_VIDEO_MAX_BYTES, DEFAULT_VIDEO_MODEL, DEFAULT_WEB_SEARCH_TIMEOUT_MS, DEFAULT_XAI_OAUTH_MODEL, DEFAULT_XAI_SEARCH_MODEL, DEFAULT_X_SEARCH_TIMEOUT_MS, MAX_N as EDIT_MAX_N, type EffectivePluginOptions, GROK_46_MODEL, GROK_VIDEO_FILE_PATH, GROK_XAI_CLIENT_ID, GROK_XAI_SLOT_KEY, type GrokImportProbe, type LoginChallenge, type OptionValueSource, PREFERRED_XAI_OAUTH_MODEL, type PresentedPluginOptions, type ResponseChainRecord, type ResponseChainStore, type SearchRequest, type SearchResult, type SearchSource, type StoredPluginOptions, type VideoSourceContext, VideoTaskManager, type VideoTaskManagerOptions, type VideoTaskResult, type VideoTaskState, XAI_BUILTIN_SEARCH_FUNCTION_NAMES, XAI_IMAGES_EDIT_URL, XAI_IMAGES_URL, XAI_MODELS_URL, XAI_OAUTH_AUTH_FILENAME, XAI_OAUTH_AUTH_IMPORT_PATH, XAI_OAUTH_AUTH_LOGIN_PATH, XAI_OAUTH_AUTH_LOGOUT_PATH, XAI_OAUTH_AUTH_MODELS_PATH, XAI_OAUTH_AUTH_OPTIONS_PATH, XAI_OAUTH_AUTH_PROXY_PATH, XAI_OAUTH_AUTH_STATUS_PATH, XAI_OAUTH_ROUTE, XAI_OAUTH_STREAM_IDLE_TIMEOUT_MS, XAI_PI_PROVIDER, XAI_RESPONSES_URL, XAI_SERVER_X_SEARCH_REJECT_NAMES, type XaiOAuthAuthStatus, XaiOAuthCredentialStore, XaiOAuthSearchError, XaiOAuthSearchProvider, XaiOAuthSession, type XaiOAuthTokenSource, type XaiOAuthWebAuthStatus, type XaiResponsesWrapOptions, type XaiSearchTool, alignExtension, apply, applyGrokImagineEditTool, applyGrokImagineTool, applyGrokSearchTools, applyGrokVideoTools, applyStatefulContinuation, applyXaiProxy, applyXaiResponsesPayload, applyXaiServerSearchRejectTools, breakStaleWriterLock, buildEditRequestBody, buildSearchToolPayload, capSources, catalogModels, clientInputDelta, createFileResponseChainStore, createMemoryResponseChainStore, createXaiOAuthAdapter, createXaiOAuthSearchTokenSource, decodeFirstImage, extensionFor as editExtensionFor, extractClientInputItems, extractModelIds, fetchLiveModelIds, filterSelectedChatModelIds, fingerprintInputItem, formatGrokSearchOutput, grokAuthPath, imagineModelId, importGrokAuth, importXaiOAuthFromGrok, importXaiOAuthSession, includeForSearchTool, inject, installXaiFetchHook, isClientOriginatedInputItem, isComposerChatModel, isGrokAuthDocument, isGrokAuthPath, isPidAlive, isPreviousResponseError, isToolOutputInputItem, isUserInputItem, lockPathForAuthFile, loginXaiOAuth, loginXaiOAuthSession, logoutXaiOAuth, mapXaiSearchResponse, materializeLiveModel, mergeLiveCatalog, mergePluginOptions, name, normalizeDataImageUri, optionsPath, parseAttachmentSpec, parseGrokAuthDocument, parseGrokWebSearchArgs, parseLockPid, parseXSearchArgs, preferredXaiOAuthModel, preferredXaiOAuthModelFrom, presentPluginOptions, probeGrokAuth, readStoredOptions, readStoredProxyUrl, registerGrokCapabilityRoutes, registerGrokVideoFileRoute, registerXaiOAuthAuthRoutes, removeGrokAuthSlot, resolveImageSources, resolveNestedSearchTools, resolveStatefulResponses, resolveXaiOAuthStorePath, resolveXaiProxyUrl, runImageEdit, safeDetail, safeMessage, sanitizeRejectToolEvent, sanitizeStoredOptions, setXaiProxyUrl, sniffEditableImageMediaType, sniffImageMediaType, stripRejectToolCalls, wrapXaiResponsesProvider, writeGrokAuthDocument, writeStoredOptions, writeStoredProxyUrl, xaiOAuthAuthPath, xaiOAuthAuthStatus, xaiProxyPath };