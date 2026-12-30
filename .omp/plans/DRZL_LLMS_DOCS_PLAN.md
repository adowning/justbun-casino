# DRZL `llms.txt` + `llms-full.txt` from local docs sources

## Context

Create `llms.txt` (index of every DRZL docs page) and `llms-full.txt` (all pages concatenated) for https://use-drzl.github.io/drzl/, output to `docs/drzl/` in this repo. The full markdown source for the entire site is already on disk at `/home/ash/Downloads/drzl-master/docs/**/*.md`: 72 files, 729,682 bytes, verified 2026-12-30 to match the live VitePress site 1:1 (69 sidebar pages + Roadmap/Sponsor nav pages + home `index.md` = 72). Upstream publishes no `llms.txt`/`sitemap.xml` (both 404), so both files are generated locally from those sources; no network fetch is needed when the local tree is present.

## Approach

### 1. Generate both files with one throwaway script

Write a Python 3 stdlib-only script to `/tmp/gen-drzl-llms.py` (scratch outside the repo; do not commit it), run it once from the repo root, and keep only the two outputs. Input root: `/home/ash/Downloads/drzl-master/docs`. Output dir: `docs/drzl` (create it). Page order is fixed — home first, then live sidebar DOM order, then the two nav-menu pages:

| # | Source path (under `docs/`) | Public URL | List title |
| --- | --- | --- | --- |
| 0 | `index.md` | `https://use-drzl.github.io/drzl/` | DRZL |
| 1 | `guide/getting-started.md` | `…/drzl/guide/getting-started.html` | Getting Started |
| 2 | `guide/configuration.md` | `…/drzl/guide/configuration.html` | Configuration |
| 3 | `quickstarts/supabase-neon.md` | `…/drzl/quickstarts/supabase-neon.html` | Supabase and Neon (Postgres) |
| 4 | `quickstarts/planetscale.md` | `…/drzl/quickstarts/planetscale.html` | PlanetScale (MySQL) |
| 5 | `quickstarts/cloudflare-d1.md` | `…/drzl/quickstarts/cloudflare-d1.html` | Cloudflare D1 (SQLite) |
| 6 | `cli.md` | `…/drzl/cli.html` | Overview |
| 7 | `cli/init.md` | `…/drzl/cli/init.html` | init |
| 8 | `cli/generate.md` | `…/drzl/cli/generate.html` | generate |
| 9 | `cli/watch.md` | `…/drzl/cli/watch.html` | watch |
| 10 | `cli/analyze.md` | `…/drzl/cli/analyze.html` | analyze |
| 11 | `cli/explain.md` | `…/drzl/cli/explain.html` | explain |
| 12 | `cli/doctor.md` | `…/drzl/cli/doctor.html` | doctor |
| 13 | `cli/generate-orpc.md` | `…/drzl/cli/generate-orpc.html` | generate:orpc |
| 14 | `cli/generate-trpc.md` | `…/drzl/cli/generate-trpc.html` | generate:trpc |
| 15 | `cli/output.md` | `…/drzl/cli/output.html` | Output and exit codes |
| 16 | `generators/zod.md` | `…/drzl/generators/zod.html` | Zod |
| 17 | `generators/valibot.md` | `…/drzl/generators/valibot.html` | Valibot |
| 18 | `generators/arktype.md` | `…/drzl/generators/arktype.html` | ArkType |
| 19 | `generators/typebox.md` | `…/drzl/generators/typebox.html` | TypeBox |
| 20 | `generators/effect.md` | `…/drzl/generators/effect.html` | Effect Schema |
| 21 | `generators/json-schema.md` | `…/drzl/generators/json-schema.html` | JSON Schema |
| 22 | `generators/openapi.md` | `…/drzl/generators/openapi.html` | OpenAPI Document |
| 23 | `generators/orpc.md` | `…/drzl/generators/orpc.html` | oRPC |
| 24 | `generators/trpc.md` | `…/drzl/generators/trpc.html` | tRPC |
| 25 | `generators/hono.md` | `…/drzl/generators/hono.html` | Hono |
| 26 | `generators/express.md` | `…/drzl/generators/express.html` | Express |
| 27 | `generators/fastify.md` | `…/drzl/generators/fastify.html` | Fastify |
| 28 | `generators/nestjs.md` | `…/drzl/generators/nestjs.html` | NestJS |
| 29 | `generators/graphql.md` | `…/drzl/generators/graphql.html` | GraphQL |
| 30 | `generators/pothos.md` | `…/drzl/generators/pothos.html` | Pothos |
| 31 | `generators/mcp.md` | `…/drzl/generators/mcp.html` | MCP |
| 32 | `generators/next.md` | `…/drzl/generators/next.html` | Next.js |
| 33 | `generators/ai.md` | `…/drzl/generators/ai.html` | AI SDK |
| 34 | `generators/tanstack-start.md` | `…/drzl/generators/tanstack-start.html` | TanStack Start |
| 35 | `generators/h3.md` | `…/drzl/generators/h3.html` | h3 and Nitro |
| 36 | `generators/effect-http.md` | `…/drzl/generators/effect-http.html` | Effect HttpApi |
| 37 | `generators/ts-rest.md` | `…/drzl/generators/ts-rest.html` | ts-rest |
| 38 | `generators/openapi-fetch.md` | `…/drzl/generators/openapi-fetch.html` | openapi-fetch |
| 39 | `generators/forms.md` | `…/drzl/generators/forms.html` | forms |
| 40 | `generators/elysia.md` | `…/drzl/generators/elysia.html` | Elysia |
| 41 | `generators/service.md` | `…/drzl/generators/service.html` | Service classes |
| 42 | `generators/seed.md` | `…/drzl/generators/seed.html` | Seed data |
| 43 | `generators/fast-check.md` | `…/drzl/generators/fast-check.html` | fast-check arbitraries |
| 44 | `generators/nested-relations.md` | `…/drzl/generators/nested-relations.html` | Nested Relations |
| 45 | `generators/branded-keys.md` | `…/drzl/generators/branded-keys.html` | Branded Keys |
| 46 | `generators/constraints.md` | `…/drzl/generators/constraints.html` | Constraint Data |
| 47 | `adapters/overview.md` | `…/drzl/adapters/overview.html` | Adapters overview |
| 48 | `templates/standard.md` | `…/drzl/templates/standard.html` | Standard template |
| 49 | `templates/orpc-service.md` | `…/drzl/templates/orpc-service.html` | oRPC + Service template |
| 50 | `templates/custom.md` | `…/drzl/templates/custom.html` | Custom templates |
| 51 | `adapters/router.md` | `…/drzl/adapters/router.html` | Router adapter hooks |
| 52 | `examples/recipes.md` | `…/drzl/examples/recipes.html` | Recipes |
| 53 | `examples/relations.md` | `…/drzl/examples/relations.html` | Relations |
| 54 | `examples/validation-mix.md` | `…/drzl/examples/validation-mix.html` | Validation mix |
| 55 | `examples/seed.md` | `…/drzl/examples/seed.html` | Seeding and bulk inserts |
| 56 | `examples/nextjs-server-actions.md` | `…/drzl/examples/nextjs-server-actions.html` | Next.js server actions |
| 57 | `examples/react-hook-form.md` | `…/drzl/examples/react-hook-form.html` | React Hook Form |
| 58 | `examples/tanstack-form.md` | `…/drzl/examples/tanstack-form.html` | TanStack Form |
| 59 | `guide/troubleshooting.md` | `…/drzl/guide/troubleshooting.html` | Troubleshooting |
| 60 | `guide/upgrading.md` | `…/drzl/guide/upgrading.html` | Upgrade notes |
| 61 | `guide/drizzle-majors.md` | `…/drzl/guide/drizzle-majors.html` | drizzle-orm 0.4x and v1 |
| 62 | `guide/runtimes.md` | `…/drzl/guide/runtimes.html` | Bun and Deno |
| 63 | `packages/analyzer.md` | `…/drzl/packages/analyzer.html` | Analyzer package |
| 64 | `packages/validation-core.md` | `…/drzl/packages/validation-core.html` | Validation Core package |
| 65 | `guide/verification.md` | `…/drzl/guide/verification.html` | How it is verified |
| 66 | `guide/edge-runtimes.md` | `…/drzl/guide/edge-runtimes.html` | Edge runtimes |
| 67 | `guide/stale-output.md` | `…/drzl/guide/stale-output.html` | Stale output |
| 68 | `guide/comparison.md` | `…/drzl/guide/comparison.html` | Compared with the first-party validators |
| 69 | `guide/benchmarks.md` | `…/drzl/guide/benchmarks.html` | Benchmarks |
| 70 | `roadmap/premium-templates.md` | `…/drzl/roadmap/premium-templates.html` | Roadmap |
| 71 | `sponsor.md` | `…/drzl/sponsor.html` | Sponsor |

Hardcode this table as data in the script (path, URL, title). Derive each list summary deterministically from the page body: first non-empty paragraph after the H1 (after frontmatter for `index.md`), whitespace collapsed, markdown link syntax `[text](url)` reduced to `text`, truncated to at most 160 characters followed by `…` only if truncated. Fail loudly (`sys.exit` naming the path) if any of the 72 files is missing — never silently skip a page.

### 2. Emitted `docs/drzl/llms.txt` shape

```text
# DRZL

> DRZL reads your Drizzle schema and generates the validation schemas, API routers and typed services that go with it. Twenty-seven generators, one install.

## Docs

- [DRZL](https://use-drzl.github.io/drzl/): <summary>
- [Getting Started](https://use-drzl.github.io/drzl/guide/getting-started.html): <summary>
… (72 entries, table order)

## Full documentation

- [llms-full.txt](https://use-drzl.github.io/drzl/llms-full.txt): Full DRZL documentation for this site, with every page concatenated.
```

The blockquote description is `docs/index.md` frontmatter `description` verbatim.

### 3. Emitted `docs/drzl/llms-full.txt` normalization

Concatenate the 72 normalized pages in table order, each preceded by:

```text
---
Source: https://use-drzl.github.io/drzl/<path>.html
---
```

(with `https://use-drzl.github.io/drzl/` for `index.md`). Per page, apply exactly: (a) strip YAML frontmatter (only `index.md` and `cli.md` have it); (b) delete `::: code-group` opener and closing `:::` lines, keep all fenced blocks in order; for `::: tip|warning|info|danger <title>` openers emit `**<title>**` as its own line instead, then delete the closing `:::`; (c) rewrite titled fences ` ```<lang> [<label>]` to ` ```<lang>`; (d) rewrite internal links `](<path>)` where `<path>` starts with `/` (310 occurrences, e.g. `](/guide/benchmarks)`, with optional `#anchor`) to `](https://use-drzl.github.io/drzl/<path>.html<anchor>)`, and `](/` alone to `](https://use-drzl.github.io/drzl/)`; external `http(s):` links unchanged. No `<!--@include-->` directives exist in the sources (verified), so no include expansion is needed.

## Critical files & anchors

- `/home/ash/Downloads/drzl-master/docs/index.md` — frontmatter `description` feeds the `llms.txt` blockquote; only file with `layout: home` and no H1.
- `/home/ash/Downloads/drzl-master/docs/.vitepress/config.ts` — confirms `base: '/drzl/'` behind every public URL mapping.
- `docs/drzl/llms.txt`, `docs/drzl/llms-full.txt` — the only two outputs; do not add the generator script to the repo.

## Verification

From the repo root, after running the script:

1. `grep -c '^- \[' docs/drzl/llms.txt` → `73` (72 doc entries + 1 full-documentation entry); `grep -c '^Source: ' docs/drzl/llms-full.txt` → `72`.
2. `diff <(find /home/ash/Downloads/drzl-master/docs -name '*.md' | sed 's|.*/docs/||;s|\.md$||' | sort) <(printf '%s\n' <the 72 source paths from the table> | sort)` → no output (every source page is covered exactly once).
3. `grep -c '^:::' docs/drzl/llms-full.txt` → `0`; `grep -c '^```[a-z-]* \[' docs/drzl/llms-full.txt` → `0`; `grep -c '](/' docs/drzl/llms-full.txt` → `0` (all internal links absolutized).
4. `wc -c docs/drzl/llms.txt docs/drzl/llms-full.txt` → `llms-full.txt` under 729,682 bytes (frontmatter/containers stripped) and over 600,000 bytes (no page dropped); spot-check first entry is home/`DRZL` and last entries are Roadmap then Sponsor in both files.

## Assumptions & contingencies

- Output location is `docs/drzl/` (chosen over repo-root `docs/`) to keep the ~700 KB DRZL dump separate from this repo's own `adr/` and `agents/` docs. If reality is X (a different folder is wanted), move both files together; contents are path-independent.
- If `/home/ash/Downloads/drzl-master/docs` is absent at execution time, fall back to fetching the same 72 paths from `https://raw.githubusercontent.com/use-drzl/drzl/master/docs/<path>` (verified reachable 2026-12-30, identical byte count); mapping, order, and normalization unchanged.
