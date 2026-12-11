//

// Derived from dsh-xai (https://github.com/MirDie/dsh-xai), Apache-2.0.

// Modified for dsh-grok-kit — see NOTICE for the full attribution.

//

/** xAI subscription adapter assembled from public dsh-llm-pi-ai extension points. */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { AuthContext } from '@earendil-works/pi-ai'
import { catalogModels, preferredXaiOAuthModelFrom } from './catalog.ts'
import {
  XAI_OAUTH_ROUTE,
  XAI_OAUTH_STREAM_IDLE_TIMEOUT_MS,
} from './ids.ts'
import type { XaiOAuthSession } from './session.ts'
import { withSearchRequest } from './session-search-policy.ts'

/** Host defaults for the dsh-llm-pi-ai image budget (see its resolved profile schema). */
const MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_REQUEST_IMAGES = 50
const IMAGE_OFFLOAD_COUNT_QUANTUM = 10
const REQUEST_IMAGE_BUDGET_COUNT = 20
const REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048
const REQUEST_IMAGE_MAX_BYTES = 1024 * 1024

/**
 * One profile shape across every supported host generation.
 *
 * dsh-llm-pi-ai renamed and added image-budget fields twice, and each release
 * only reads the names it knows:
 *
 *   field                       0.2.0-rc.2 / 0.2.1  0.2.2  0.2.3
 *   maxRequestImageBytes        ✓                    ✓       ✓
 *   requestImagePixelBudget     ✓                    ✓       ✓
 *   requestImageMaxBytes        ✓ (read)             ✓ (read)  — (renamed)
 *   maxImageBytes               —                    —       ✓ (read)
 *   maxRequestImages            —                    ✓       ✓
 *   imageOffloadCountQuantum    —                    ✓       ✓
 *   requestImageBudgetCount     —                    —       ✓
 *
 * Sending the union satisfies each of them: an unknown key is inert on a host
 * that does not read it. The two per-image names carry the same number so no
 * host generation silently changes the cap we ask for.
 *
 * What each host then *does* with that cap differs, by its own design:
 *
 *   - 0.2.0 / 0.2.1 / 0.2.2 pass `requestImageMaxBytes` straight through as
 *     the per-image byte cap, so the effective limit is the 1 MiB we send.
 *     These generations have no profile-level image *count* limit at all.
 *   - 0.2.3 takes `min(allocated, maxImageBytes)`, where `allocated` is
 *     `floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3` =
 *     `floor(20 MiB / 20 / 4) * 3` = 786,432 bytes (768 KiB). The 1 MiB we send
 *     is therefore the *upper* bound there and 768 KiB is what applies.
 *
 * So the effective per-image cap is 1 MiB on the older hosts and 768 KiB on
 * 0.2.3. That follows each host's native budget policy rather than fighting it;
 * forcing 1 MiB on 0.2.3 would mean inflating `maxRequestImageBytes` and with
 * it the whole request budget.
 */
type ResolvedProfile = ResolvedPiAiProviderProfile & {
  requestImageMaxBytes?: number
  maxImageBytes?: number
  maxRequestImages?: number
  imageOffloadCountQuantum?: number
  requestImageBudgetCount?: number
}

/** Minimal pi-ai AuthContext over the host process environment and filesystem. */
function hostAuthContext(): AuthContext {
  return {
    env: async name => process.env[name],
    fileExists: async path => existsSync(path.startsWith('~') ? join(homedir(), path.slice(2)) : path),
  }
}

/** Prefer the newest mainline model (grok-4.7) the current list has. */
export function preferredXaiOAuthModel(
  models: readonly { id: string }[] = catalogModels(),
): string {
  return preferredXaiOAuthModelFrom(models)
}

/**
 * Create the SuperGrok adapter without a dsh fork.
 * The public pi-ai adapter owns streaming, tools, reasoning, and compaction;
 * this plugin supplies the OAuth credential store/config and an account model
 * list. `resolveApiKey` deliberately returns undefined: authentication goes
 * through the profile's pi-ai provider, whose oauth channel reads the same
 * credential store pi-ai itself refreshes under its own lock — one auth source
 * for chat, model listing, and the search tools.
 */
export function createXaiOAuthAdapter(
  session: XaiOAuthSession,
  resolveAttachments: () => AttachmentStore | undefined,
): PiAiAdapter {
  let cached: { provider: ReturnType<XaiOAuthSession['provider']>; map: Map<string, ResolvedProfile> } | undefined
  const adapter = new PiAiAdapter({
    profiles: () => {
      const piProvider = session.provider()
      if (cached?.provider === piProvider) return cached.map
      const map = new Map<string, ResolvedProfile>([[XAI_OAUTH_ROUTE, {
        provider: XAI_OAUTH_ROUTE,
        displayName: 'xAI Grok',
        streamIdleTimeoutMs: XAI_OAUTH_STREAM_IDLE_TIMEOUT_MS,
        retryPolicy: resolveRetryPolicy(undefined, 'dsh-grok-kit retryPolicy'),
        configuredMaxTokens: new Map(),
        modelErrors: new Map(),
        piProvider,
        reasoning: 'high',
        maxRequestImageBytes: MAX_REQUEST_IMAGE_BYTES,
        maxRequestImages: MAX_REQUEST_IMAGES,
        imageOffloadCountQuantum: IMAGE_OFFLOAD_COUNT_QUANTUM,
        requestImageBudgetCount: REQUEST_IMAGE_BUDGET_COUNT,
        requestImagePixelBudget: REQUEST_IMAGE_PIXEL_BUDGET,
        requestImageMaxBytes: REQUEST_IMAGE_MAX_BYTES,
        maxImageBytes: REQUEST_IMAGE_MAX_BYTES,
      }]])
      cached = { provider: piProvider, map }
      return map
    },
    resolveApiKey: async () => undefined,
    auth: {
      credentials: session.store,
      authContext: hostAuthContext(),
    },
    resolveAttachments,
  })
  const stream = adapter.stream.bind(adapter)
  adapter.stream = request => withSearchRequest(request, () => stream(request))
  const prepareCall = adapter.prepareCall.bind(adapter)
  adapter.prepareCall = async (...args) => {
    const prepared = await prepareCall(...args)
    return { ...prepared, stream: request => withSearchRequest(request, () => prepared.stream(request)) }
  }
  return adapter
}
