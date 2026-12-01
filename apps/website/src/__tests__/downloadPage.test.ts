import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import androidRelease from '../../../web/public/downloads/android.json'
import { seoFiles } from '../../seo'
import { counterpartPage, findPage, pageMeta } from '../catalog'
import { DownloadPage, formatBytes } from '../components/DownloadPage'

const PUBLIC = resolve(import.meta.dirname, '../../../web/public')

describe('download page and TWA package metadata', () => {
  it('registers /download/ and /en/download/ as paired public routes in sitemap', () => {
    const zh = findPage('/download/')
    const en = findPage('/en/download/')
    expect(zh?.kind).toBe('download')
    expect(en?.kind).toBe('download')
    expect(counterpartPage(zh!)).toEqual(en)
    expect(counterpartPage(en!)).toEqual(zh)
    expect(pageMeta(zh!).title).toContain('下载幕芽')
    expect(pageMeta(en!).title).toContain('Download Muvloom')

    const files = seoFiles('https://muvloom.online', true)
    expect(files['sitemap.xml']).toContain('https://muvloom.online/download/')
    expect(files['sitemap.xml']).toContain('https://muvloom.online/en/download/')
  })

  it('renders direct APK download link, version, checksum, locale QR, and iOS steps in zh-CN and en', () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      const html = renderToStaticMarkup(createElement(DownloadPage, { locale }))
      expect(html).toContain(`href="${androidRelease.url}"`)
      expect(html).toContain(`download="${androidRelease.filename}"`)
      expect(html).toContain(`v${androidRelease.version}`)
      expect(html).toContain(formatBytes(androidRelease.sizeBytes))
      expect(html).toContain(
        locale === 'en' ? '/downloads/download-qr-en.svg' : '/downloads/download-qr.svg',
      )
      expect(html).toContain('href="/image"')
      expect(html).toContain('aria-live="polite"')
    }
  })

  it('keeps android.json metadata in sync with the checked-in signed APK', () => {
    const apkPath = resolve(PUBLIC, androidRelease.url.replace(/^\//, ''))
    const apkBytes = readFileSync(apkPath)
    const sha256 = createHash('sha256').update(apkBytes).digest('hex')
    expect(apkBytes.byteLength).toBe(androidRelease.sizeBytes)
    expect(sha256).toBe(androidRelease.sha256)
    expect(androidRelease.packageId).toBe('online.muvloom.app')
  })

  it('publishes valid Digital Asset Links for the TWA package', () => {
    const raw = readFileSync(resolve(PUBLIC, '.well-known/assetlinks.json'), 'utf8')
    const entries = JSON.parse(raw) as Array<{
      relation: string[]
      target: { namespace: string; package_name: string; sha256_cert_fingerprints: string[] }
    }>
    expect(entries.length).toBeGreaterThan(0)
    const entry = entries[0]!
    expect(entry.relation).toContain('delegate_permission/common.handle_all_urls')
    expect(entry.target.namespace).toBe('android_app')
    expect(entry.target.package_name).toBe('online.muvloom.app')
    expect(entry.target.sha256_cert_fingerprints[0]).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
  })
})
