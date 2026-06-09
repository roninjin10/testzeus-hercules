# Smithers Demo: Durable Feature Runs

## What this adds

Two files. Both opt-in. Neither touches an existing CI job.

- **`.smithers/workflows/run-feature.tsx`** — a Smithers workflow that wraps
  one Gherkin feature run as four checkpointed nodes: `planner →
  nav-agent → executor → assertion`. A `HumanTask` gate blocks before
  `nav-agent` when `navAgent="sec"` (so `SecNavAgent` never runs on someone
  else's auth surface without approval). The workflow then `Signal`-waits
  on `trace-uploaded` after the executor finishes, so the Playwright trace
  artifact from CI flows back into the assertion frame.
- **`.github/workflows/smithers-test.yml`** — a `workflow_dispatch`-only CI
  workflow that runs the Smithers workflow against one feature, uploads
  the trace + Smithers run dir, then `smithers signal`s the resume.

## Why this helps Hercules

Today, when one Gherkin step is flaky, you rerun all of `make test`. With
this demo branch you can:

1. `smithers ps` — see the live run.
2. `smithers fork <runId>` — branch from the **planner** frame to try a
   different `navAgent` (e.g. `api` instead of `browser`) without
   re-parsing the `.feature` file.
3. `smithers replay <runId> --node executor` — rerun the **one** flaky
   pytest invocation with the planner output, nav-agent plan, and
   approval gate all hydrated from the original frame. No re-approval,
   no re-planning.
4. `smithers timeline <runId>` — see exactly which scenario failed and
   jump to the trace upload that proves it.

The bigger upside: the **SecNavAgent** path stops being implicit.
`SMITHERS_DEMO.md` documents the gate; the workflow enforces it; CI logs
who approved.

## Trying it locally

```bash
# Install the orchestrator once
npm install -g smithers-orchestrator

# Run the productSearch feature end-to-end
smithers up .smithers/workflows/run-feature.tsx \
  --input featurePath=tests/future_test_features/productSearch/productSearch.feature \
  --input navAgent=browser

# Or surface the SecNavAgent gate
smithers up .smithers/workflows/run-feature.tsx \
  --input featurePath=tests/test_not_for_ci/SecTesting/SecTesting.feature \
  --input navAgent=sec
# → pauses at `approve-sec-nav`; `smithers approve <runId>` to resume.
```

## What this does NOT change

- `make test`, `make lint`, `make install-extra` — untouched.
- `main-test.yml`, `main-push.yml`, `non-main-*.yml`, `release.yml` —
  untouched. The new CI workflow is dispatch-only and runs in parallel
  to the existing gate.
- `testzeus_hercules/` — no source change. The Smithers workflow only
  shells out to the same `uv run pytest` that `make test` runs today.

If `smithers-orchestrator` is not installed, the `.tsx` workflow file is
just inert documentation. The repo behaves exactly as it does today.
