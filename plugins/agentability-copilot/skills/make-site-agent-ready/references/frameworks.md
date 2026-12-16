# Where each file goes so that it is served at the path the check requests

A file in the repository scores nothing until the built site serves it at the exact path. Find
the framework, put the file where that framework serves static files from the site root, build,
and confirm with `curl` against the local server.

## Detect the framework

| Evidence in the repository | Framework |
|---|---|
| `next.config.*`, `next` in `package.json` | Next.js |
| `astro.config.*` | Astro |
| `svelte.config.js` with `@sveltejs/kit` | SvelteKit |
| `nuxt.config.*` | Nuxt |
| `docusaurus.config.*` | Docusaurus |
| `vite.config.*` with none of the above, an `index.html` at the project root | Vite single-page app |
| `angular.json` | Angular |
| `hugo.toml`, `hugo.yaml`, or `config.toml` beside `content/` and `layouts/` or `themes/` | Hugo |
| `_config.yml` with `_layouts/`, `_posts/` or a `Gemfile` naming `jekyll` | Jekyll |
| `.eleventy.js` or `eleventy.config.*` | Eleventy |
| `index.html` and no build tool | Plain static site |

In a monorepo, find the package that builds the public site first (the deploy configuration names
its folder) and work inside it.

## Static files, generated files and the homepage head

| Framework | Static folder (file `X` is served at `/X`) | Generate instead of a static file | Homepage `<head>` for JSON-LD | Build output |
|---|---|---|---|---|
| Next.js | `public/` | App Router: `app/robots.ts`, `app/sitemap.ts`, `app/llms.txt/route.ts` | `app/layout.tsx` or `app/page.tsx` (server component); Pages Router: `next/head` in `pages/index.*` | `.next/`, or `out/` with `output: "export"` |
| Astro | `public/` | `src/pages/llms.txt.ts` endpoint; `@astrojs/sitemap` | the layout used by `src/pages/index.astro` | `dist/` |
| SvelteKit | `static/` | `src/routes/llms.txt/+server.ts`, `src/routes/sitemap.xml/+server.ts` | `src/app.html`, or `<svelte:head>` in `src/routes/+layout.svelte` | `build/` or `.svelte-kit/output/` |
| Nuxt 3 | `public/` (Nuxt 2: `static/`) | `server/routes/llms.txt.ts`; `@nuxtjs/robots`, `@nuxtjs/sitemap` | `useHead` in `app.vue` or `pages/index.vue` | `.output/public/` |
| Docusaurus | `static/` | sitemap plugin (in `preset-classic`) writes `/sitemap.xml` on a production build | `headTags` in `docusaurus.config.*` | `build/` |
| Vite single-page app | `public/` | none | `index.html` at the project root | `dist/` |
| Angular | `public/` (v18 and later); earlier, a path listed under `assets` in `angular.json` | none | `src/index.html` | `dist/PROJECT/`, with a `browser/` subfolder on recent versions |
| Hugo | `static/` | `/sitemap.xml` is built in; robots.txt from `layouts/robots.txt` when `enableRobotsTXT = true` | the head partial, usually `layouts/partials/head.html` (override a theme's copy; do not edit the theme) | `public/` |
| Jekyll | the project root | `jekyll-sitemap` plugin writes `/sitemap.xml` | `_includes/head.html` or `_layouts/default.html` | `_site/` |
| Eleventy | none by default: add `eleventyConfig.addPassthroughCopy({ "public": "/" })`, or name each file | a template with `permalink: /llms.txt` | the base layout in `_includes/` | `_site/` |
| Plain static | beside `index.html` | none | `index.html` | the folder itself |

Paths under `/.well-known/` go in a `.well-known` folder inside the static folder, for example
`public/.well-known/mcp/server-card.json`.

## Traps, by framework

- **Next.js.** `public/robots.txt` together with `app/robots.ts` (or `public/sitemap.xml` with
  `app/sitemap.ts`) is a build conflict; keep one. JSON-LD in a component marked `"use client"`
  that renders only after data loads is not in the HTML. A `middleware.ts` (`proxy.ts` in recent
  versions) that redirects every unauthenticated request also redirects `/llms.txt` and
  `/robots.txt`: exclude them in its `matcher`.
- **Astro.** `@astrojs/sitemap` writes `/sitemap-index.xml`, not `/sitemap.xml`. Declare
  `Sitemap: https://DOMAIN/sitemap-index.xml` in robots.txt. The integration needs `site` set in
  `astro.config.*`.
- **SvelteKit.** `export const ssr = false` in a root layout empties the homepage HTML (A3, A4, A6).
  With `adapter-static` and a `fallback` page, the host usually answers a missing file with that
  page (see the catch-all rewrite below).
- **Nuxt.** `ssr: false` in `nuxt.config.*` has the same effect. If `@nuxtjs/robots` is installed,
  the module produces the robots.txt that is served: set the rules in its configuration and read
  the served file, not `public/robots.txt`.
- **Docusaurus.** The sitemap exists only after `npm run build`; the dev server does not serve it.
  Verify against `npm run serve`.
- **Vite single-page app, Angular without SSR.** The homepage HTML is an empty mount point, so A3
  and A6 fail and no static file can fix them. Options to put to the owner: prerender the public
  routes at build time, or move the marketing pages to a framework with server rendering. Static
  JSON-LD in `index.html` does fix A4.
- **Hugo.** With `enableRobotsTXT = true` Hugo generates robots.txt from `layouts/robots.txt`.
  Do not also keep `static/robots.txt`; edit the template and read the served file. `baseURL` must be the production URL or the sitemap lists wrong addresses.
- **Jekyll.** Folders starting with a dot are skipped: add `include: [".well-known"]` to
  `_config.yml`. A file with front matter is processed; one without is copied as is, which is what
  `llms.txt` wants. `jekyll-sitemap` must be in `plugins:` and, on GitHub Pages, in the allowed set
  (it is).
- **Eleventy.** A file that is neither a template nor passed through is silently left out. Name
  `.well-known` explicitly in the passthrough rather than relying on a glob to pick up a dot folder.
- **WordPress and other CMS sites.** robots.txt is usually virtual, produced by the CMS or an SEO
  plugin, and a "discourage search engines" setting or a security plugin is a common source of a
  block nobody chose. The fix is in that setting, not in the theme repository.

## Hosting rules that change what a path returns

Read `vercel.json`, `netlify.toml`, `_redirects`, `firebase.json`, `staticwebapp.config.json` or
the server configuration before trusting a local result.

- **Catch-all rewrite to `index.html`** (`"source": "/(.*)"` or `"**"` with destination
  `/index.html`; Netlify `/* /index.html 200`). Vercel, Netlify and Firebase Hosting all serve a
  file that exists in the build output before applying the rewrite. So the rewrite never hides a
  real file; it turns a *missing* file into a 200 HTML page. Confirm:

  ```bash
  curl -s -o /dev/null -w '%{http_code} %{content_type}\n' https://DOMAIN/llms.txt
  ```

  `200 text/html` means the file is not in the build output. List the output folder from the table
  above and find out why.
- **`ignore` and `headers` rules.** A Firebase `ignore` glob such as `**/.*` can drop `.well-known`
  from the upload. A header rule may force a `Content-Type`. Check the deployed path with `curl`.
- **Redirect of the bare domain to `www`** (or the reverse) is fine: the evaluator follows it.
- **Authentication in front of the site** (password protection, preview protection) answers 401
  to the evaluator. See "when not to use" in the skill.

## Finding the deployed domain

Look in this order and stop at the first clear answer:

1. A `CNAME` file (repository root, `public/`, `static/` or `docs/`).
2. The framework's site setting: `site` in `astro.config.*`, `url` in `docusaurus.config.*` or
   Jekyll's `_config.yml`, `baseURL` in Hugo's configuration, `metadataBase` in a Next.js layout,
   `kit.prerender.origin` in `svelte.config.js`, `site.url` in `nuxt.config.*`.
3. `homepage` in `package.json`.
4. Absolute URLs the site already publishes about itself: the `Sitemap:` line of an existing
   robots.txt, `<link rel="canonical">`, Open Graph `og:url`.
5. Hosting files. `.firebaserc` names the project, whose default host is `PROJECT.web.app`.
   `vercel.json` and `netlify.toml` rarely name the domain, but their redirects sometimes do.
6. The README.

If two candidates disagree, or only a default host such as `*.vercel.app` turns up, ask the owner
which domain visitors use.
