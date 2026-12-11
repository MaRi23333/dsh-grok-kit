import { describe, expect, it } from 'vitest'
import { settingsStyles } from '../src/client/settings-styles.ts'

/**
 * Light-mode regression guard for the settings stylesheet.
 *
 * `.gk-feature` (the experimental-feature card on the Search and Media pages)
 * used to pin `background: #111214; color: #f7f7f8`, so it stayed black while
 * the rest of the page followed the host's light theme. Every background, text
 * and border colour must therefore come from a host token, directly or through
 * a `--gk-*` alias that resolves to one. `color-mix()` over tokens is fine; a
 * literal colour is not.
 *
 * The parser walks nested at-rules recursively and audits **every** definition
 * of an alias, because both are ways a fixed colour can come back while a
 * flat scan still looks clean:
 *
 *   - a rule inside `@container … { … }` (a flat `[^{}]+\{[^}]*\}` scan stops at
 *     the outer brace and never sees it);
 *   - a later `.gk-feature { --gk-surface: #111214 }` overriding the alias —
 *     auditing only the first definition, or only the names, misses it.
 */
const LITERAL = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g

interface Declaration { property: string; value: string }
interface Rule { selector: string; declarations: Declaration[] }
interface Block { prelude: string; rules: Rule[] }

/** Split a declaration list on top-level `;` only: `var()` / `url()` may contain one. */
function splitDeclarations(body: string): Declaration[] {
  const out: Declaration[] = []
  let depth = 0
  let current = ''
  for (const char of body) {
    if (char === '(') depth += 1
    else if (char === ')') depth = Math.max(0, depth - 1)
    if (char === ';' && depth === 0) {
      out.push(...parseDeclaration(current))
      current = ''
      continue
    }
    current += char
  }
  out.push(...parseDeclaration(current))
  return out
}

function parseDeclaration(text: string): Declaration[] {
  const trimmed = text.trim()
  if (trimmed === '') return []
  const colon = trimmed.indexOf(':')
  if (colon < 0) return []
  return [{ property: trimmed.slice(0, colon).trim(), value: trimmed.slice(colon + 1).trim() }]
}

/** Parse a stylesheet into rules, descending into at-rule blocks. */
function parse(css: string): Block[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const blocks: Block[] = [{ prelude: '', rules: [] }]

  const walk = (text: string, into: Block): void => {
    let index = 0
    while (index < text.length) {
      const open = text.indexOf('{', index)
      if (open < 0) break
      const prelude = text.slice(index, open).trim()
      // Find the matching close brace, counting nesting.
      let depth = 1
      let close = open + 1
      while (close < text.length && depth > 0) {
        if (text[close] === '{') depth += 1
        else if (text[close] === '}') depth -= 1
        close += 1
      }
      const body = text.slice(open + 1, close - 1)
      if (prelude.startsWith('@')) {
        // An at-rule block: recurse so its inner rules are audited too.
        const nested: Block = { prelude, rules: [] }
        walk(body, nested)
        blocks.push(nested)
        into.rules.push({ selector: prelude, declarations: [] })
      } else {
        into.rules.push({ selector: prelude, declarations: splitDeclarations(body) })
      }
      index = close
    }
  }

  walk(stripped, blocks[0]!)
  return blocks
}

function allRules(): Rule[] {
  return parse(settingsStyles).flatMap(block => block.rules)
}

/** Strip `var(...)` entirely: its fallback only applies without the host token. */
function withoutVars(value: string): string {
  let previous
  do {
    previous = value
    value = value.replace(/var\((?:[^()]|\([^()]*\))*\)/g, '')
  } while (value !== previous)
  return value
}

function literalColours(value: string): string[] {
  return [...withoutVars(value).matchAll(LITERAL)].map(match => match[0])
}

const COLOUR_PROPERTIES = new Set([
  'background', 'color', 'border', 'border-color', 'border-top-color', 'border-right-color',
  'border-bottom-color', 'border-left-color', 'outline', 'outline-color', 'accent-color',
  'box-shadow', 'text-shadow', 'text-decoration-color', 'caret-color', 'column-rule-color',
])

function colourOffenders(): string[] {
  const offenders: string[] = []
  for (const rule of allRules()) {
    for (const declaration of rule.declarations) {
      if (!COLOUR_PROPERTIES.has(declaration.property)) continue
      const literals = literalColours(declaration.value)
      if (literals.length > 0) offenders.push(`${rule.selector} { ${declaration.property} } → ${literals.join(', ')}`)
    }
  }
  return offenders
}

describe('settings stylesheet light mode', () => {
  it('parses nested at-rules instead of stopping at the outer brace', () => {
    const selectors = allRules().map(rule => rule.selector)
    expect(selectors).toContain('.grok-settings .gk-feature')
    // A rule that only exists inside @container must still be visible.
    expect(selectors).toContain('.grok-settings .gk-fields')
    expect(selectors.some(selector => selector.startsWith('@container'))).toBe(true)
  })

  it('resolves every --gk-* alias to a host token in every definition', () => {
    const definitions = new Map<string, string[]>()
    for (const rule of allRules()) {
      for (const declaration of rule.declarations) {
        if (!declaration.property.startsWith('--gk-')) continue
        const list = definitions.get(declaration.property) ?? []
        list.push(declaration.value)
        definitions.set(declaration.property, list)
      }
    }
    expect(definitions.size).toBeGreaterThan(0)

    const backed = new Set<string>()
    for (let changed = true; changed;) {
      changed = false
      for (const [name, values] of definitions) {
        if (backed.has(name)) continue
        // Every definition must be token-backed, not just one of them: a later
        // `.gk-feature { --gk-surface: #111214 }` would otherwise pass.
        if (values.every(value => /var\(--dsw-/.test(value) || [...backed].some(alias => value.includes(`var(${alias}`)))) {
          backed.add(name)
          changed = true
        }
      }
    }
    const unbacked = [...definitions].filter(([name]) => !backed.has(name)).map(([name]) => name)
    expect(unbacked).toEqual([])
  })

  it('draws the experimental-feature card from tokens, not a fixed dark colour', () => {
    const cards = allRules().filter(rule => rule.selector === '.grok-settings .gk-feature')
    expect(cards.length).toBeGreaterThan(0)
    for (const card of cards) {
      const properties = Object.fromEntries(card.declarations.map(declaration => [declaration.property, declaration.value]))
      expect(properties['background']).toBe('var(--gk-surface)')
      expect(properties['color']).toBe('var(--gk-text)')
    }
    // No descendant rule may pin the old inverse colours back onto the card.
    const descendants = allRules().filter(rule => /^\.grok-settings \.gk-feature[ >.]/.test(rule.selector))
    for (const rule of descendants) {
      for (const declaration of rule.declarations) {
        if (!COLOUR_PROPERTIES.has(declaration.property)) continue
        expect(literalColours(declaration.value)).toEqual([])
      }
    }
  })

  it('leaves no literal colour on any colour property, nested rules included', () => {
    expect(colourOffenders()).toEqual([])
  })

  it('rejects a fixed colour reintroduced inside an at-rule block', () => {
    const tampered = settingsStyles.replace(
      '@container grok-settings (max-width: 460px) {',
      '@container grok-settings (max-width: 460px) {\n  .grok-settings .gk-feature { background: #111214; }',
    )
    expect(tampered).not.toBe(settingsStyles)
    const literals = [...parse(tampered).flatMap(block => block.rules)]
      .flatMap(rule => rule.declarations)
      .filter(declaration => COLOUR_PROPERTIES.has(declaration.property))
      .flatMap(declaration => literalColours(declaration.value))
    expect(literals).toContain('#111214')
  })

  it('rejects an alias override that would turn the card dark again', () => {
    const tampered = `${settingsStyles}\n.grok-settings .gk-feature { --gk-surface: #111214; --gk-text: #f7f7f8; }\n`
    const values = [...parse(tampered).flatMap(block => block.rules)]
      .flatMap(rule => rule.declarations)
      .filter(declaration => declaration.property === '--gk-surface' || declaration.property === '--gk-text')
      .map(declaration => declaration.value)
    // The audit above requires every definition to be token-backed; these are not.
    expect(values.filter(value => !/var\(--dsw-/.test(value))).toEqual(['#111214', '#f7f7f8'])
  })

  it('keeps a legitimate descendant layout rule acceptable', () => {
    const tampered = `${settingsStyles}\n.grok-settings .gk-feature .description { margin: 0; padding: 4px; }\n`
    const literals = [...parse(tampered).flatMap(block => block.rules)]
      .flatMap(rule => rule.declarations)
      .filter(declaration => COLOUR_PROPERTIES.has(declaration.property))
      .flatMap(declaration => literalColours(declaration.value))
    expect(literals).toEqual([])
  })

  it('accepts a token-only color-mix and a var() fallback chain', () => {
    expect(literalColours('color-mix(in srgb, var(--gk-danger) 5%, var(--gk-surface))')).toEqual([])
    expect(literalColours('var(--dsw-alias-label-primary, #171717)')).toEqual([])
    expect(literalColours('linear-gradient(rgb(1 2 3), #fff)')).toEqual(['rgb(1 2 3)', '#fff'])
  })
})
