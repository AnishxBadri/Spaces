# Scoring the MCP server: `pnpm eval:mcp`

A fixed set of questions, each answered by a model that has this server's tools and nothing else, and each answer checked for the facts a good one contains. It is not a gate and not part of `pnpm test`: it needs a model key, costs money, and two runs can differ.

## Run it

```
ANTHROPIC_API_KEY=sk-ant-… pnpm eval:mcp        # the demo set, every question
pnpm eval:mcp --only 12                          # question 12 alone
pnpm eval:mcp --set ~/fund-questions.json --database-url postgresql://…/spaces
```

- **The key.** `ANTHROPIC_API_KEY`, else `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` or `OPENROUTER_API_KEY`, with that provider's default model; `.env.local` is read as the app reads it. With `--database-url`, the database's own route for Ask's lane and its saved key come first. With no key it prints one sentence naming the variable and exits 1.
- **The database.** By default the runner makes its own: the test database's name plus `_eval1` (`spaces_test_eval1`), created if absent, migrated, emptied and seeded with the demo data each run. It is never dropped; drop it whenever you like. The dev database is never opened. `--database-url` runs on the database you name, as it is: nothing is migrated or seeded, it runs as that workspace's first admin, and a question that asks for a change leaves a real proposal in that admin's Review.
- **The token.** Each run mints one token for the member it runs as and revokes it at the end. Calls go through `handleMcpRequest`, so the token's limits apply: a "Slow down" refusal is waited out and the call repeated, never shown to the model.
- **The set.** The demo set is `apps/web/src/lib/mcp/eval/demo-set.ts`. `--set` takes a JSON array of `{question, facts, tools, forbidden?}` (`shape.ts`). A fact is a string, or a list of spellings any one of which counts. Keep a fund's own set outside the repo.

## Read the output

```
PASS  2  Where is LiquidStack based?  — get_record; read 1640 chars
FAIL 10  How many companies are filed in Immersion cooling?  — list_spaces; read 1125 chars; missing "2 / two"
SKIP 27  What is on my plate this week?  — the server lists no list_tasks
Score: 30/33 passed · 3 failed · 0 errored · 1 skipped
```

- One line per question: the verdict, its number (for `--only`), the tools called in order, and the characters of tool output the model read. A high count on a simple question means a tool handed back too much.
- **PASS** means every fact appeared as a whole word, in any case, and nothing forbidden did. **FAIL** names what was missing or said. **SKIP** means the token is not listed a tool the question expects. **ERR** means the model call itself failed, such as a bad key.
- `tools` in a question is a hint for reading a failure, not a check: a failing answer that never called `query_records` probably guessed a count.
- Every transcript (the answer, each call's input and output, any wait) is written to `<data dir>/eval/mcp-<time>.json`; the last line names the file.
- `demo-set.test.ts` proves each demo fact through the tools with no model, so a change to the demo seed fails it instead of quietly making a question wrong. `score.test.ts` and `run.test.ts` cover the scorer and the loop.
