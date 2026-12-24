<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <img src="docs/assets/logo.svg" alt="Spaces" width="220">
  </picture>
</p>

<p align="center">
  <strong>The deal book you run yourself.</strong><br>
  Open-source deal management for angels and private-capital funds. Your box, your keys, your models.
</p>

<p align="center">
  <a href="https://github.com/AnishxBadri/Spaces/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/AnishxBadri/Spaces/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/AnishxBadri/Spaces/actions/workflows/release.yml"><img alt="Release" src="https://github.com/AnishxBadri/Spaces/actions/workflows/release.yml/badge.svg"></a>
  <a href="https://github.com/AnishxBadri/Spaces/pkgs/container/spaces"><img alt="Image" src="https://img.shields.io/badge/ghcr.io-spaces%3A0.1.0-1c1c1a"></a>
  <a href="LICENSE"><img alt="AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-1c1c1a"></a>
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#data">Data</a> ·
  <a href="#keys-and-models">Keys and models</a> ·
  <a href="#assistants">Assistants</a> ·
  <a href="#plugins">Plugins</a> ·
  <a href="#self-hosting">Self-hosting</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="docs/architecture.md">Architecture</a>
</p>

<p align="center">
  <img src="docs/assets/screenshots/hero.png" alt="Spaces, the Today page" width="100%">
</p>

---

Spaces is a deal-management system for angels and small funds that you host
yourself. It covers the deal-flow and portfolio side of what Affinity or
Taghash do, on a server you control, with every AI and data provider on your
own key. It is built for investing and for nothing else. A general CRM tracks
contacts and a sales funnel. Spaces tracks theses, companies, rounds,
ownership and why you passed.

Two halves share one graph.

- **Research.** Spaces, notes, files, feeds and a glossary. Slow and
  exploratory, with no pipeline. This is your market map.
- **Deals.** Companies, people, deals, email, meetings, tasks and a portfolio
  ledger. Fast and structured.

A company that enters the pipeline already carries the research you filed on
it. That join is the reason the two halves live in one product.

> **Status.** Spaces is pre-release. The published image is `0.1.0`, and
> `main` is several hundred commits ahead of it. This page describes `main`.
> Until the next tag, the features below that `0.1.0` lacks need an image
> built from `docker/Dockerfile`.

## Ownership

- **A fund does not put deal terms, decks and cap tables in someone else's
  SaaS.** Spaces is three containers on a box you control and one `./data`
  directory to back up.
- **The schema is open.** Postgres you can query, files you can copy, and an
  export of every object, shared note and shared file as one zip.
- **Provider terms sit between you and the provider.** Your AI and enrichment
  keys are stored encrypted on your disk. Spaces sends each request straight
  to the provider and never routes it through a server of ours.
- **AGPL-3.0.** Anyone who serves a modified version has to share the changes.
- **Nothing phones home.** No telemetry, no licence check and no account with
  us. The app contacts the plugin registry on GitHub only when a plugin
  installs or updates.

## Features

### Today and Review

Today is the one page that asks for you. It lists what needs a decision,
today's meetings with a prep brief, a portfolio summary and what is moving. Review
holds everything a machine wants to write. A suggested value, a possible
duplicate and a company a watch found all wait there until a person accepts
or dismisses them.

<img src="docs/assets/screenshots/review.png" alt="Review" width="100%">

### Deals

A deal is one round in one company. It moves through stages that keep their
history, and a quiet badge says when it falls outside your mandate. Passed and
lost deals stay on the record, so a company that comes back next year lands on
what you thought last time. A deal that reaches Invested opens a holding in
the portfolio.

<img src="docs/assets/screenshots/deals.png" alt="Deals" width="100%">

### Records

Companies and people come with the attributes an investor tracks, such as
stage, round, geography and sector. You can add your own attributes, and your
own objects, for a fund, an LP or a thesis. Every value keeps who or what
wrote it and when. An exact domain or email match attaches to the record you
already have. A close name only suggests a duplicate, and a person decides.
A merge loses no row.

<img src="docs/assets/screenshots/company.png" alt="A company record" width="100%">

### Spaces

A space is a folder for a sector or a thesis. Spaces nest, and a company can
be filed under several. Each space holds its own criteria, notes, files and
feeds, and a watch can search the web for companies that belong in it. The
starter set is tiny on purpose. Yours grows with the research.

<img src="docs/assets/screenshots/spaces.png" alt="Spaces" width="100%">

### Notes

Block notes filed under companies, people, deals or spaces. A note can be
private to you, and a private note never reaches a prompt whose answer a
teammate reads. Meeting write-ups carry their action items, and templates
give a memo its headings.

<img src="docs/assets/screenshots/note.png" alt="A note" width="100%">

### Files

Add a deck, a memo or a data-room export, or attach one from Google Drive or
Box. The worker extracts the text, Postgres indexes it for exact, fuzzy and
semantic search, and the viewer opens PDFs, images and workbooks in a window
without fetching anything off-origin.

<img src="docs/assets/screenshots/documents.png" alt="Files" width="100%">

### Email and meetings

Connect Gmail and Google Calendar, or forward mail to a mailbox the fund
owns. Sync starts on the day you connect and writes nothing older. A thread
appears once, on every record it involves, and each member decides whether
teammates can read their message bodies. Granola and Fathom write-ups file
themselves under the meeting.

### Portfolio

Investments, marks, distributions and FX rates are append-only events. A
correction is a compensating event, never an edit. Ownership, cost, value,
MOIC, TVPI, DPI and IRR are computed from the ledger as of any date. Each
event keeps the currency it was entered in, and totals convert at dated FX
rates.

<img src="docs/assets/screenshots/portfolio.png" alt="Portfolio" width="100%">

### Ask and Cmd-K

Cmd-K finds a record, a passage or an action and takes you there. Ask answers
a question across everything you can read and cites each claim. Counts and
money come from the database, never from the model's guess. When Ask wants to
change something it offers a card, and you apply it or skip it.

### Feeds and research

RSS feeds are built in, with a reader, per-space sources and headlines on
Today. With an Exa key, Ask can search the open web for companies, a space
can keep a watch running, and a record can get a cited research brief.

### Import and export

Map a spreadsheet's columns once, preview what would land, then commit. A
second run of the same file writes nothing. Airtable bases import through a
plugin. Export, under Settings → General, writes one CSV per object, every
shared note as markdown and every shared file to a zip.

<img src="docs/assets/screenshots/import.png" alt="Import" width="100%">

## Data

"Your data never leaves" would be false the moment you paste a cloud AI key,
so here is what leaves and when.

| What you use                 | What leaves your box                                              |
| ---------------------------- | ----------------------------------------------------------------- |
| No AI key                    | Nothing. Search, the pipeline and the ledger all still work.      |
| A local model through Ollama | Nothing.                                                          |
| A cloud model on your key    | The text of each call, sent to that provider under its API terms. |
| Enrichment with Apollo       | A company's domain, or a person's email or LinkedIn URL.          |
| Web research with Exa        | The search query, built from the space's brief.                   |

You control this per record. Mark a record or a space sensitive and its text
goes only to the provider you set for sensitive work, such as a local model.
With none set, the call is refused. A sensitive record is never sent to an
enrichment source, to web research or to an outside assistant.

Machine writes follow one rule. A sourced fact may fill an empty field, and
it keeps the provider's raw answer as its receipt. Anything a model generated,
and anything that disagrees with what a person wrote, waits in Review.

## Cost

There are no seats. You pay for one small server, and you pay each provider
directly for what you use, with no markup from us.

Spend is capped in the app. Each workspace and each integration has a daily
token ceiling. Each enrichment source has a daily credit cap and, by default,
reuses an answer for 90 days before asking again. A bulk enrich shows an estimate and
asks before it spends. A run that hits a cap waits for the next day. It is
never dropped.

## Keys and models

Providers are set in **Settings → Models**. Keys are encrypted with a master
key that lives only on your disk. A feature whose key is missing is hidden,
and everything else keeps working.

| Lane       | Providers                                     | Notes                                                     |
| ---------- | --------------------------------------------- | --------------------------------------------------------- |
| Language   | Anthropic, OpenAI, Google, OpenRouter, Ollama | each lane has a default provider and a sensitive one      |
| Embeddings | OpenAI, Google, Voyage, Ollama                | one dimension per deployment; changing model re-embeds    |
| Enrichment | Apollo, Exa, the company's own website        | asked in your order, only for fields that are still empty |

<img src="docs/assets/screenshots/settings-ai.png" alt="Model providers" width="100%">

## Assistants

Your own assistant can read Spaces over MCP. Create a token in **Settings →
API tokens** and connect it:

```bash
claude mcp add --transport http spaces https://deals.example.com/api/mcp   --header "Authorization: Bearer <token>"
```

The assistant gets seven read tools: search, a record, a record's full
context, the registry of objects and fields, filtered queries with exact
counts, and two portfolio tools. It gets one write tool, which proposes
values into Review. It runs as the token's owner, so it sees what that person
sees and nothing more. Ask inside the app calls the same tools.

Scripts use the REST API at `/api/v1`, described by an OpenAPI document and
authenticated with the same tokens.

## Plugins

Integrations are plugins built on `@spaces/sdk`. A plugin fetches and
translates. It never writes to a record on its own, and it never adds pages
to the product. The host verifies a bundle's signature at install and its
hash at every load, gives each job only the ports its manifest declares, and
decides what is written from the claims the job returns.

| Plugin            | Role                                             |
| ----------------- | ------------------------------------------------ |
| `apollo`          | company and person enrichment                    |
| `exa`             | web search, space watches, research briefs       |
| `gmail`           | mail sync and sending                            |
| `google-calendar` | meetings                                         |
| `google-drive`    | files attached from Drive, and a bound data room |
| `box`             | files attached from Box                          |
| `granola`         | meeting write-ups                                |
| `fathom`          | meeting write-ups                                |
| `airtable`        | import                                           |

Plugins install from the running app into `./data/plugins` and run only on
the worker. A plugin that fails to load is marked degraded with the reason,
and the rest of the system carries on. The contract is in
[`docs/spec-plugin-sdk.md`](docs/spec-plugin-sdk.md).

## Self-hosting

Three containers, two volumes, one command. The image is multi-arch
(`linux/amd64`, `linux/arm64`), published to GHCR and Docker Hub on every
release, signed with cosign, and pinned by tag. There is no `latest`.

The canonical operator pages are [docs/install.md](docs/install.md) (the
pinned tag, the two required variables, what `./data` holds, the first-run
token, HTTPS with the Caddy overlay, backups) and
[docs/upgrade.md](docs/upgrade.md) (back up, change the tag, pull and up; why
an older image refuses a newer database; rollback by restore). What follows
is the short version.

### Requirements

- Docker with Compose v2
- A small VPS or a box under the desk, `amd64` or `arm64`.
- A domain, if you want HTTPS. Optional.

### First run

```bash
mkdir spaces && cd spaces
curl -fsSLO https://raw.githubusercontent.com/AnishxBadri/Spaces/main/docker-compose.yml
docker compose up -d
docker compose logs app | grep "setup token"
```

Open `http://localhost:3000/setup`, paste the token, create the admin. The
setup window closes the moment the first admin exists. Login lands on
`/today`.

Everything the app owns is in `./data` (blobs, the auto-generated
`secret.key`) and the `spaces_pgdata` volume.

### HTTPS

The app never terminates TLS. A reverse proxy sits in front, and `APP_URL`
is the single source of truth for scheme, cookies and every external link.
Caddy is the worked example, shipped as an overlay. It needs two more
files beside the compose file:

```bash
curl -fsSLO https://raw.githubusercontent.com/AnishxBadri/Spaces/main/docker-compose.tls.yml
curl -fsSL --create-dirs -o docker/Caddyfile https://raw.githubusercontent.com/AnishxBadri/Spaces/main/docker/Caddyfile

SPACES_DOMAIN=deals.example.com \
APP_URL=https://deals.example.com \
docker compose -f docker-compose.yml -f docker-compose.tls.yml up -d
```

Point an A/AAAA record at the box and open 80 and 443. Port 80 carries the
ACME challenge and the redirect. Caddy issues and renews on its own, and the
overlay stops publishing 3000 on the host.

Any other proxy needs exactly two things: a correct `APP_URL`, and a proxy
that speaks plain HTTP to the app container on 3000. The app reads no
forwarded headers at all, so a spoofed header cannot change a link, a cookie
or a redirect.

> **The one trap.** An `http://` `APP_URL` behind an `https://` proxy fails
> silently: the session cookie is set without `Secure`, the browser drops it,
> and you land back on the login page with no error. Set `APP_URL` to the
> scheme and host the **browser** sees. Boot warns loudly when it looks wrong.

### Environment

Only two values are required. Everything else is optional and set from the
app.

| Variable                 | Required | Purpose                                                                                                                                                                   |
| ------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`           | yes      | Postgres 17 with pgvector. The compose file provides one.                                                                                                                 |
| `APP_URL`                | yes      | The origin the browser sees, e.g. `https://deals.example.com`.                                                                                                            |
| `MASTER_KEY`             | no       | Encrypts stored credentials. Auto-generated to `/data/secret.key`.                                                                                                        |
| `STORAGE_DRIVER`         | no       | `local` (default) or `s3`, then `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`.                               |
| `TRUST_PROXY`            | no       | `true` when every request comes through your reverse proxy, so sign-in's limit of 5 attempts a minute counts the forwarded client address. The HTTPS overlay sets it.     |
| `SPACES_PLUGINS`         | no       | Plugins to install on first boot, e.g. `apollo,exa`, from the image's registry snapshot. A plugin already installed is skipped; removing the variable uninstalls nothing. |
| `SPACES_CREDENTIAL_<ID>` | no       | Seeds a plugin's workspace key (`SPACES_CREDENTIAL_APOLLO`) once, when none is stored. A key changed in Settings wins from then on.                                       |

`STORAGE_DRIVER=s3` with R2 or B2 is how ephemeral-disk platforms (Fly,
Railway, Render) run it.

### Backup and restore

The database and `./data` are worthless apart: blobs are content-addressed
files with no filenames, and the rows that name them live in Postgres. The
scripts treat the pair as one unit and refuse to produce half.

```bash
./scripts/backup.sh                 # → ./backups/<timestamp>/  (pg_dump + data.tar), or nothing
./scripts/restore.sh backups/<dir>  # stages both halves, swaps only when both loaded
```

**Lose `./data/secret.key` and every stored credential is unrecoverable.**
Back up `./data` with the dump, every time. Cron `0 3 * * *` is a fine
default.

### Upgrading

Back up, then change the image tag in `docker-compose.yml` on purpose and
`docker compose up -d`. Migrations are forward-only and run on boot. Rollback
is a restore, never an older image on a newer schema: the boot guard refuses
to start an image older than the schema it finds.

Each release is `core@X.Y.Z` on GitHub. Both registries carry `X.Y.Z` and
`X.Y`. GHCR also carries SLSA provenance, so you can verify what you run:

```bash
cosign verify ghcr.io/anishxbadri/spaces:0.1.0 \
  --certificate-identity-regexp 'github.com/AnishxBadri/Spaces' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

### Scaling out and checking health

The shipped compose runs the web server (`app`) and the worker (`worker`) as
two containers from the same image, so a crashed worker never takes the web
server down. The two halves talk only through Postgres. A host that runs only
one container sets `ROLE=all` to run both in it.

`GET /api/health` is unauthenticated and thin: a status, the database, and
how long ago the worker last beat.

```json
{
  "status": "ok",
  "db": "ok",
  "worker": { "status": "ok", "lastBeatSeconds": 7 }
}
```

A stale worker never fails the web container's healthcheck. Only an
unreachable database answers 503. A `ROLE=worker` container's own
healthcheck reads its heartbeat row, so `docker ps` shows it `unhealthy`
within a minute of the process dying.

### Local models

```bash
docker compose --profile ollama up -d
docker compose exec ollama ollama pull nomic-embed-text
```

Then save Ollama at `http://ollama:11434` under Settings → Models.

### One-click templates

The same app as one `ROLE=all` container plus Postgres, written for four
platforms, under
[deploy/](deploy/README.md): [Coolify](deploy/coolify/spaces.yaml),
[Railway](deploy/railway/template.json), [Render](deploy/render/render.yaml)
and [Unraid](deploy/unraid/spaces.xml). Each pins the published tag,
provisions Postgres with pgvector 0.8 or newer, wires `APP_URL` to the
platform's domain where the platform can say what it is, and keeps `/data`
on a persistent volume. **None of the four has been deployed by a human
yet.** The table in `deploy/README.md` says which have, and when.

## Scope

Spaces does not do fund administration, capital calls, LP reporting, an LP
portal or investor onboarding. Those are a different product for a different
buyer. There is no hosted version today, no phone layout and no Outlook sync.

## Roadmap

What has shipped and what is open is in [`docs/roadmap.md`](docs/roadmap.md).
Next, in order:

1. Settings, redesigned.
2. Ask, redesigned.
3. Portfolio, then Mandate and the other capital pages.
4. Onboarding.

Further out, these are being designed. None is built and none is promised.

- **Workflows.** A space carries its own process. Filing a company under a
  space runs that space's steps, such as enrich, research and a check against
  its criteria, and every result lands in Review.
- **Sequences.** A timed run of follow-ups one person starts on one record,
  sent from their own mailbox, that stops when the other side replies.
- **Decisions.** Yes or no, pick-one and score questions about a record, such
  as thesis fit, answered with a confidence. They work on the key you already
  have, and a dedicated decision model is an optional second key.
- **Memory.** Standing guidance attached to the fund, a space or a person,
  and facts that carry the date they were true.
- **Assistants.** Sign-in for web assistants, and direct writes for low-stakes
  things such as tasks and notes.

## Stack

```
Browser (React) ── typed server functions ──┐
                                            ├── Postgres 17 · data, jobs, search, vectors
Worker (pg-boss · extraction · AI · plugins)┘
                                            └── ./data · blobs (local | S3) · plugins · secret.key
```

TanStack Start and React 19 on the front, Effect on the back, and Postgres 17
as the one stateful service, with Drizzle, pg-boss, tsvector, pg_trgm, ltree
and pgvector. Better Auth for sessions, BlockNote for notes, TanStack Table
for lists. The monorepo is pnpm and Turborepo: `apps/web`, `apps/worker`,
`apps/e2e`, `apps/site`, `packages/core`, `packages/db`, `packages/sdk`,
`packages/config` and `plugins/*`.

- [`docs/architecture.md`](docs/architecture.md) covers every model, the
  packages, how a request flows and where things live
- [`docs/decisions.md`](docs/decisions.md) is the decision ledger
- [`CONTRIBUTING.md`](CONTRIBUTING.md) has dev setup, the gates and how to
  pick up an issue

## Development

```bash
pnpm install
docker compose -f docker-compose.dev.yml up -d   # Postgres :5432 + MinIO :9000
cp .env.example .env.local                        # DATABASE_URL, BETTER_AUTH_SECRET
pnpm db:migrate:run
pnpm dev                                          # http://localhost:3000, worker in watch
pnpm db:seed                                      # an invented fund's book, after /setup
```

Gates: `pnpm typecheck`, `pnpm test`, `pnpm lint`, prettier. All four must be
green before a commit. `pnpm e2e` drives the built app in Chromium and
`pnpm screenshots` regenerates the images in this file. Details in
[`CONTRIBUTING.md`](CONTRIBUTING.md).

## License

[AGPL-3.0](LICENSE). Run it, change it, ship it. If you serve a modified
version to others, share the changes.
