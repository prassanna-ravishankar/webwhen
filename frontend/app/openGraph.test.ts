import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// A page's `openGraph` replaces the layout's whole, so a page that builds its
// own silently drops the share image. Every page must use lib/seo/openGraph.
const APP_DIR = dirname(fileURLToPath(import.meta.url))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf-8' })
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    .map((f) => join(dir, f))
}

describe('Open Graph metadata', () => {
  const files = sourceFiles(APP_DIR)

  it('finds the pages it guards', () => {
    expect(files.some((f) => f.endsWith(join('explore', 'page.tsx')))).toBe(true)
  })

  it.each(files)('%s builds openGraph only through the helper', (file) => {
    const source = readFileSync(file, 'utf-8')
    expect(source).not.toMatch(/\bopenGraph:\s*\{/)
    expect(source).not.toMatch(/\btwitter:\s*\{/)
  })
})
