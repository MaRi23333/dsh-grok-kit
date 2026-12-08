/** Opt-in video defaults shared by host configuration and settings presentation. */
/** Browser-safe shared route contract; no host imports are needed by the client. */
export const GROK_VIDEO_FILE_PATH = '/plugins/dsh-grok-kit/video/file'
export const DEFAULT_VIDEO_MODEL = 'grok-imagine-video-1.5'
/** Live grok-imagine-video ids this plugin accepts (from GET /v1/models). */
export const SUPPORTED_VIDEO_MODELS = ['grok-imagine-video', 'grok-imagine-video-1.5', 'grok-imagine-video-1.5-lite'] as const
export const DEFAULT_VIDEO_MAX_BYTES = 100 * 1024 * 1024
export const MIN_VIDEO_MAX_BYTES = 1024 * 1024
/** Keep host admission aligned with the bounded browser download path in the first version. */
export const MAX_VIDEO_MAX_BYTES = DEFAULT_VIDEO_MAX_BYTES

export function validVideoModel(value: unknown): value is string {
  return typeof value === 'string' && (SUPPORTED_VIDEO_MODELS as readonly string[]).includes(value)
}

export function validVideoMaxBytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
    && value >= MIN_VIDEO_MAX_BYTES && value <= MAX_VIDEO_MAX_BYTES
}
