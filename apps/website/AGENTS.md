# Public website

Read `../web/DESIGN.md` before visual work. Share the workbench's UI primitives, auth form and semantic tokens; do not duplicate auth protocols.

- TanStack Start pre-renders every entry in `src/catalog.ts`; publish `dist/client` only (no runtime SSR or server functions, never publish `dist/server`). Use ordinary links for public navigation.
- `/` and `/en/` are marketing homepages; `/login/` and `/en/login/` are noindex and reuse the workbench login form. Successful login goes to `/image`; example CTAs never auto-enqueue prompts.
- Guide content lives in `../web/src/features/guide/content`. Never drop a published URL or anchor: map it in `moved` for a noindex redirect.
- `PUBLIC_ORIGIN` is required for canonical/hreflang/JSON-LD/sitemap; `SEARCH_INDEXING=false` disables indexing, sitemap and `llms.txt`.
- Final Pages output is built via `pnpm --filter @image-playground/web build:static-host` (`build:site` is intermediate only).
