//

// Derived from dsh-xai (https://github.com/MirDie/dsh-xai), Apache-2.0.

// Modified for dsh-grok-kit — see NOTICE for the full attribution.

//

/** Browser half: xAI Grok account management inside dsh Settings. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { XaiSettings } from './XaiSettings.tsx'
import type { XaiOAuthSettingsInjected } from './XaiSettings.tsx'
import { en, zh } from './locales.ts'
import type { XaiOAuthSettingsKey } from './locales.ts'
import { registerSettingsNavIcon } from './nav-icon.ts'
import { applyImagineViews } from './imagine-view.tsx'
import { applyVideoViews } from './video-view.tsx'
import { applyGrokMediaView } from './grok-media-view.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'settings.xai-oauth': XaiOAuthSettingsKey
  }
}

/** Host injects `slots` from dsh-client-ui-slots; we only need this surface. */
declare module '@deepseek-ai/cordis' {
  interface Context {
    slots: {
      inject(name: string, setup: () => (() => void) | void): void
      entries(name: string): readonly unknown[]
      register(
        spec: {
          name: string
          id?: string
          key?: string
          order?: number
          label?: () => string
          inject: () => unknown
        },
        component: unknown,
      ): () => void
    }
    /** Session bindings used by the imagine result views (structural view). */
    sessions: unknown
  }
}

export const name = 'dsh-grok-kit-client'
export const inject = ['slots', 'locale']

export function apply(ctx: Context): void {
  const namespace = 'settings.xai-oauth'
  ctx.effect(() => {
    try {
      return ctx.locale.register(namespace, { zh, en })
    } catch (error) {
      // Another bundle (e.g. an old dsh-xai) already registered this namespace;
      // reuse its copy rather than failing the client boot.
      console.warn('dsh-grok-kit: settings locale namespace already registered; reusing the existing copy.', error)
      return () => undefined
    }
  }, 'dsh-grok-kit: settings copy')
  const t = ctx.locale.bind(namespace) as XaiOAuthSettingsInjected['t']
  ctx.slots.inject('settings.section', () => {
    const existing = ctx.slots.entries('settings.section').some(entry => (entry as { id?: string }).id === 'xai-oauth')
    if (existing) {
      console.warn('dsh-grok-kit: settings section slot already registered; keeping the existing entry.')
      return () => undefined
    }
    return ctx.slots.register({
      name: 'settings.section',
      id: 'xai-oauth',
      order: 16,
      label: () => t('nav'),
      inject: (): XaiOAuthSettingsInjected => ({ t }),
    }, XaiSettings)
  })

  registerSettingsNavIcon(ctx)

  // Session image views for grok_imagine / grok_imagine_edit, merged from
  // the former dsh-grok-imagine-ui companion plugin.
  applyImagineViews(ctx)
  applyVideoViews(ctx)

  // Conversation-page "Media & tasks" tab: moves the capability snapshot and
  // the local video task list (with clear/archive actions) out of the settings
  // Media page and onto the conversation surface, one click away.
  applyGrokMediaView(ctx)
}
