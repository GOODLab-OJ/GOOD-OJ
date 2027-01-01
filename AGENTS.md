# GOOD-OJ agent guide

GOOD-OJ is a customized Hydro fork (TypeScript monorepo). Keep changes small, verify them, and preserve existing data and user-visible behavior.

## Where things live

- Backend core: `packages/hydrooj/src/{model,handler,lib}`.
- UI templates/styles: `packages/ui-default/{templates,pages,components}`.
- AI authoring optional plugins: `packages/goodoj-ai-authoring`, `packages/goodoj-ai-core`.
- AI review implementation: `packages/hydrooj/src/model/aiReview.ts`, `lib/aiReview.ts`, `handler/aiReview.ts`.
- AI review manual: `AI_REVIEW_MANUAL_TEST.md`; authoring/exam flow: `examples/exam-bank/README.md`.
- `GLOSSARY.md` defines product terminology. Use its wording in UI and docs.

## Checks

Run from the repository root when relevant:

```bash
./node_modules/.bin/tsc -p packages/hydrooj/tsconfig.json --noEmit
node -r @hydrooj/register test/ai-review.test.js
node -r @hydrooj/register test/authoring.test.js
```

- Run the narrow tests for the area you changed; run broader checks when the change is shared.
- Do not run `yarn lint` as a cleanup tool: its `--fix` mode rewrites many unrelated files.
- UI wording/layout changes need a rendered page check; a passing unit test alone is not enough.

## Invariants and boundaries

- Read `git status` before editing. Do not discard or commit unrelated local changes.
- Never commit `ai.env` or print API keys. Runtime secrets live under `~/.hydro/`.
- Default prompt templates are tested baselines. Teacher overrides are stored separately; changes to defaults affect future generations only.
- AI review permissions must go through `allowedPids`; never expose another teacher's problem summaries, code, or confirm controls.
- Preserve review concurrency guards: `versionKey`/`fingerprintRecord`, current-final `rid` checks, lease ownership and retries. Do not widen writes to records owned by another lease/version.
- Keep persisted `aiReview` data compatible. In particular `machineScore` and `machinePoints` are legacy storage names, while user-facing terminology is **初始分 / 初始总分** (never 机器分).
- AI review runs only for supported rules with external consent. Unit tests must not call an external model; mock `askAi`.
- `start-dev.sh` uses the `good-oj-local` profile and its own database; a manually started `debug` server may use the default profile and another database. Do not switch, reset, or seed databases unless the task explicitly asks.

## Working style

- Prefer the existing model/helper over a parallel implementation. Remove dead code only after checking call sites.
- When a task is ambiguous, state assumptions or ask before expanding scope. Preserve features the user asked to keep.
- Report changed behavior, checks run, and anything only manually verified or not verified. Mention if the local server needs a restart for the change to appear.
- Stage only task-related files, and do not force-push.
