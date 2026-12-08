import { settingsStyles } from './settings-styles.ts'

/** Scoped settings styling; host tokens keep both desktop themes in sync. */
export function SettingsStyles() {
  return <style>{settingsStyles}</style>
}
