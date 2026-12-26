import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { cliBuildDefines } from '../web/scripts/cli-build-defines.mjs'
import { guideImageSizes } from './imageSizes'
import { seoPlugin } from './seo'
import { pageList } from './src/catalog'

const origin = process.env.PUBLIC_ORIGIN?.replace(/\/+$/, '') || ''
if (origin && (new URL(origin).origin !== origin || !/^https?:\/\//.test(origin))) {
  throw new Error('PUBLIC_ORIGIN must be an http(s) origin')
}
const enablePostHogSourcemaps = process.env.POSTHOG_SOURCEMAPS === 'true'
// 与 apps/web/vite.config.ts 一致：posthog-cli sourcemap inject 会改写 JS 末尾写入随机 chunkId，
// 追加 8 位十六进制随机盐以匹配 scripts/retain-pages-assets.mjs 的 HASHED 规则并避免 immutable 缓存碰撞。
const websiteJsFileName = enablePostHogSourcemaps
  ? `website-assets/[name]-[hash]-${randomBytes(4).toString('hex')}.js`
  : undefined

export default defineConfig({
  publicDir: '../web/public',
  // Start prerenders through Vite preview; keep its listener and fetch on the same address family.
  preview: { host: '127.0.0.1' },
  resolve: {
    alias: { '@': resolve(import.meta.dirname, '../web/src') },
    dedupe: ['react', 'react-dom'],
  },
  define: {
    __GUIDE_IMAGE_SIZES__: JSON.stringify(
      guideImageSizes(resolve(import.meta.dirname, '../web/public')),
    ),
    __APP_VERSION__: JSON.stringify(process.env.APP_RELEASE || '0.4.0'),
    ...cliBuildDefines(),
    'import.meta.env.VITE_PUBLIC_ORIGIN': JSON.stringify(origin),
    'import.meta.env.VITE_SEARCH_INDEXING': JSON.stringify(process.env.SEARCH_INDEXING !== 'false'),
  },
  plugins: [
    tanstackStart({
      prerender: {
        enabled: true,
        autoStaticPathsDiscovery: false,
        crawlLinks: false,
        concurrency: 1,
        failOnError: true,
      },
      pages: pageList.map((page) => ({ path: page.path })),
    }),
    react(),
    seoPlugin(origin, process.env.SEARCH_INDEXING !== 'false'),
  ],
  environments: {
    client: {
      build: {
        sourcemap: enablePostHogSourcemaps ? 'hidden' : false,
        ...(websiteJsFileName
          ? {
              rolldownOptions: {
                output: {
                  entryFileNames: websiteJsFileName,
                  chunkFileNames: websiteJsFileName,
                },
              },
            }
          : {}),
      },
    },
  },
  // The preceding web build owns public assets; compose adds website output without replacing them.
  build: { copyPublicDir: false, assetsDir: 'website-assets' },
})
