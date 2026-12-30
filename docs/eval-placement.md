# Scoring placement: `pnpm eval:placement`

How often the app's placement agrees with the filings people made. For every company that has at least one pin (a filing a person made or confirmed) and something to read, it runs the filing chain's read, shortlist and decision as if the company were filed nowhere, and sets the answer beside the pins. It is not a gate and not part of `pnpm test`: it needs a model key, costs money, and two runs can differ.

## Run it

```
ANTHROPIC_API_KEY=sk-ant-… pnpm eval:placement            # every pinned company
pnpm eval:placement --limit 50                             # the first 50, by id
pnpm eval:placement --quiet                                # numbers only, no names
```

- **The key.** Read as `pnpm eval:mcp` reads it (`apps/web/src/lib/mcp/eval/keys.ts`): `ANTHROPIC_API_KEY`, else `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` or `OPENROUTER_API_KEY`, with that provider's default model; `.env.local` is read as the app reads it. Every decision goes to that model, whatever the workspace routes to `classify`. With no key it prints one sentence naming the variable and exits 1.
- **The database.** Whatever `DATABASE_URL` names, as it is: nothing is migrated or seeded, and it reads as that workspace's first admin. Every connection it opens is read-only (`default_transaction_read_only`), so the database refuses any write; the run makes none. No filing, no placement check, no run and no `ai_usage` row is written. The daily AI cap is still checked against the usage already recorded.
- **What is read.** The company's description and the shared documents and notes filed on it, as the filing chain reads them. Its pins and the app's own placements are hidden from the read, so a pinned space can be shortlisted and placed; a person's standing refusal still keeps a space out. With an embedding model set the five nearest spaces are the shortlist; without one, the level walk picks them.
- **Sensitive material.** Every key is a cloud model, so sensitive chunks are left out of the read, and a company that is sensitive itself is not asked.

## Read the output

```
3 companies with a pin on postgresql://spaces:***@localhost:5432/spaces, asking anthropic/…; read-only, nothing written
<company>: pinned <space> · shortlisted <space>, <space> · would place <space> (does)
Companies: 3 asked · 0 skipped for nothing to read · 0 not asked
Shortlist recall: 2/3 (67%) of pins among the candidates
Agreement: 2/3 (67%) of pins the app would place · 2/3 (67%) of its placements are pins
By root space:
  <root>: recall 2/3 (67%) · pins placed 2/3 (67%) · placements pinned 2/3 (67%)
Usage: 12 calls · 480 tokens in (0 cached) · 60 out · no ai_usage row written
```

- **Shortlist recall**: of the pins, how many name a space among the candidates the decision was asked over. A miss here is the shortlist's, not the decision's.
- **Agreement**: of the pins, how many the app would also place; and of what the app would place (`does` or `adjacent`), how many are pins. A space counts only as itself: a pin in a child and a placement in its parent do not agree.
- **By root space**: the same numbers with each pin and placement counted under the root above its space, most pins first.
- **Skipped** companies had nothing to read. **Not asked** ones are sensitive, or their call failed (a bad key, the cap, an answer in no shape to read); without `--quiet` each one's line says why.
- `--quiet` drops the per-company lines and numbers the roots instead of naming them, so the output can be pasted anywhere.
- `apps/web/src/lib/spaces/eval/run.test.ts` runs it on the demo data with a stand-in model and checks every table is left as it was; `score.test.ts` covers the arithmetic.
