# Natural Custom Runtime Conversation Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in, production-shaped trip-planning workflow that emits a complete Custom Runtime span hierarchy, preserves reasoning context without logging raw reasoning, and produces honest before/after W&B Conversation screenshots for Weave PR #7688.

**Architecture:** Keep the existing OpenAI-compatible pass-through as the default. `RUNTIME_DEMO=trip-planner` selects a separate demo workflow module that reuses the configured W&B Inference endpoint, records one root Turn plus LLM, Tool, and SubAgent children, and returns a normal completion or SSE stream. The Weave trace-server PR remains responsible only for establishing and propagating the conversation ID and suppressing its duplicate ingress span.

**Tech Stack:** Node.js 20+, native `node:test`, W&B Weave Node Session SDK, W&B Inference OpenAI-compatible API, GitHub draft PR, W&B Conversation UI.

## Global Constraints

- Default runtime behavior remains the current OpenAI-compatible pass-through.
- Demo activation is explicit: the only accepted non-empty value is `RUNTIME_DEMO=trip-planner`.
- Demo tools use bundled deterministic Seattle trip-planning data and require no additional credentials or network service.
- Raw `reasoning_content`, reasoning parts, and thinking parts are forwarded to inference/callers but never written to telemetry.
- Every runtime-owned span uses the propagated `X-Weave-Conversation-Id`.
- No secret values, private endpoints, customer data, or internal W&B source appear in the public repository, logs, or screenshots.
- Existing uncommitted sample-runtime work is preserved and reviewed as part of the final publication scope.

---

### Task 1: Explicit demo configuration

**Files:**
- Modify: `src/config.mjs`
- Modify: `test/config.test.mjs`
- Modify: `.env.example`

**Interfaces:**
- Produces: `config.demoMode: null | 'trip-planner'`
- Consumes: `process.env.RUNTIME_DEMO`

- [ ] **Step 1: Write failing configuration tests**

Add assertions that omitted `RUNTIME_DEMO` produces `demoMode: null`, the exact value `trip-planner` is accepted, and blank or unknown values throw an error naming only `RUNTIME_DEMO`.

- [ ] **Step 2: Verify the tests fail**

Run: `node --test test/config.test.mjs`

Expected: failure because `demoMode` is absent.

- [ ] **Step 3: Implement the strict enum parser**

Add a helper with this contract:

```js
function parseDemoMode(env) {
  const value = env.RUNTIME_DEMO;
  if (value === undefined) return null;
  if (value === 'trip-planner') return value;
  throw new Error('Invalid environment variable: RUNTIME_DEMO');
}
```

Set `demoMode: parseDemoMode(suppliedEnv)` in `loadConfig`, and document the optional value in `.env.example` without enabling it.

- [ ] **Step 4: Verify configuration behavior**

Run: `node --test test/config.test.mjs`

Expected: all configuration tests pass.

---

### Task 2: Natural trip-planner workflow and span hierarchy

**Files:**
- Create: `src/trip-planner.mjs`
- Create: `test/trip-planner.test.mjs`
- Modify: `src/runtime.mjs`
- Modify: `test/runtime.test.mjs`

**Interfaces:**
- Consumes: `config`, `telemetry`, `fetchImpl`, OpenAI completion request, and `{conversationId, signal}`.
- Produces: `createTripPlanner({config, telemetry, fetchImpl})` with `complete(request, options)` and `stream(request, options)`.
- Produces span tree: root `invoke_agent`; planning `chat`; `lookup_local_options` tool; `researcher` subagent with `search_neighborhood_notes` tool and `chat` child; final `chat`.

- [ ] **Step 1: Write failing hierarchy and output tests**

Use a recording telemetry double supporting `startLLM`, `startTool`, and `startSubagent`. Stub three downstream completions: plan, researcher note, and final answer. Assert all spans use `conversation-natural`, parentage follows the specified tree, deterministic tools return Seattle-only bundled data, and the returned response keeps the configured logical runtime model.

- [ ] **Step 2: Verify the hierarchy test fails**

Run: `node --test test/trip-planner.test.mjs`

Expected: module-not-found failure for `src/trip-planner.mjs`.

- [ ] **Step 3: Implement deterministic tool data**

Create pure helpers returning JSON-serializable records for coffee, an indoor backup, dinner, and transit. Reject no input; the demo always describes its bundled Seattle dataset accurately rather than pretending to search arbitrary locations.

- [ ] **Step 4: Implement one recorded downstream LLM call**

Create a helper that starts an LLM span, posts an OpenAI-compatible non-streaming request to `${config.inferenceBaseUrl}/chat/completions`, records sanitized input/output messages, usage, response ID/model, and finish reasons, and closes the span on both success and error. It must pass request history—including assistant `reasoning_content`—to downstream inference unchanged while using the existing generic `DownstreamError` externally.

- [ ] **Step 5: Implement the workflow**

Within `telemetry.runIsolated`, start one conversation and Turn. Run the planning LLM; record `lookup_local_options`; start the `researcher` SubAgent, its `search_neighborhood_notes` tool and LLM; then run the final synthesis LLM. Record the root Turn with the original sanitized conversation and final assistant message. Close every open span in `finally` blocks and flush once.

- [ ] **Step 6: Implement SSE adaptation**

Run the same workflow once, then emit a valid OpenAI-compatible stream containing a role/content chunk, a terminal chunk with `finish_reason`, optional usage, and `[DONE]` through the existing server framing. Preserve final `reasoning_content` in the response chunks when the downstream completion supplied it; do not add it to recorded messages.

- [ ] **Step 7: Select the demo without changing default behavior**

In `createRuntime`, construct the trip planner only when `config.demoMode === 'trip-planner'`; otherwise retain the existing pass-through implementation. Add a regression proving the default makes one downstream request and retains its current three-span Conversation → Turn → LLM lifecycle.

- [ ] **Step 8: Verify workflow tests**

Run: `node --test test/trip-planner.test.mjs test/runtime.test.mjs`

Expected: all tests pass.

---

### Task 3: Reasoning compatibility and telemetry privacy

**Files:**
- Modify: `test/server.test.mjs`
- Modify: `test/runtime.test.mjs`
- Modify: `test/trip-planner.test.mjs`
- Modify only if tests expose a defect: `src/server.mjs`, `src/runtime.mjs`, `src/trip-planner.mjs`

**Interfaces:**
- Consumes and returns OpenAI-compatible assistant `reasoning_content` in JSON and SSE.
- Produces telemetry records with reasoning fields and reasoning/thinking parts removed recursively.

- [ ] **Step 1: Add outbound JSON reasoning coverage**

Return an assistant message containing both `content` and `reasoning_content` from the runtime harness. Assert the HTTP response preserves both fields exactly.

- [ ] **Step 2: Add outbound streaming reasoning coverage**

Yield a streaming delta containing `reasoning_content`. Assert the SSE response forwards the field exactly and terminates normally.

- [ ] **Step 3: Add demo multi-turn reasoning coverage**

Send prior assistant `reasoning_content` into the trip planner. Assert the first downstream planning request preserves it, no telemetry record contains its value or a reasoning field, and final downstream reasoning remains present in the returned JSON/SSE payload.

- [ ] **Step 4: Run focused reasoning tests**

Run: `node --test test/server.test.mjs test/runtime.test.mjs test/trip-planner.test.mjs`

Expected: all tests pass without modifying production code unless a real failing boundary is found.

---

### Task 4: E2E verifier and reusable documentation

**Files:**
- Modify: `scripts/verify-e2e.mjs`
- Modify: `test/verify-e2e.test.mjs`
- Modify: `README.md`

**Interfaces:**
- Consumes: completion result with `conversation_id` and agent-span query results.
- Produces: verified IDs for Turn, three LLM spans, two Tool spans, and one SubAgent span, with no duplicate root W&B completion span.

- [ ] **Step 1: Write failing expanded-tree verifier tests**

Replace the two-span fixture with the complete hierarchy. Add mutations for missing child, wrong parent, wrong trace/conversation, error status, and duplicate W&B ingress root. Require the final LLM `response_id` to match the completion response.

- [ ] **Step 2: Verify the tests fail**

Run: `node --test test/verify-e2e.test.mjs`

Expected: failure because the verifier recognizes only Turn → LLM.

- [ ] **Step 3: Implement exact hierarchy matching**

Match spans by `conversation_id`, one root runtime Turn, shared `trace_id`, expected operation/name fields, and exact `parent_span_id` relationships. Return a structured set of span IDs and keep all polling output credential-free.

- [ ] **Step 4: Update the README**

Document `RUNTIME_DEMO=trip-planner`, the natural sample request, the expected span tree, reasoning pass-through/redaction, default pass-through behavior, and the E2E command. Remove stale two-span claims and avoid documenting temporary screenshot mechanics.

- [ ] **Step 5: Verify documentation and verifier**

Run: `node --test test/verify-e2e.test.mjs`

Expected: all verifier tests pass.

Run: `git diff --check`

Expected: no output.

---

### Task 5: Full validation, publication, and W&B evidence

**Files:**
- Review all changed public-sample files.
- Update draft PR description only; do not commit screenshot binaries.

**Interfaces:**
- Produces: published sample-runtime commit, two W&B Conversation URLs, two uploaded GitHub image URLs, and an updated Weave draft PR #7688.

- [ ] **Step 1: Run the complete local suite**

Run: `npm test`

Expected: all tests pass.

Run: `npm pack --dry-run`

Expected: only intentional public files; no `.env`, credentials, private source, or screenshots.

Run: `git diff --check`

Expected: no output.

- [ ] **Step 2: Review the complete repository delta**

Inspect `git diff origin/main...HEAD` plus preserved working-tree changes. Remove superseded planning artifacts, stale two-span documentation, duplicate helpers, and any secret/private reference. Keep the canonical README and implementation aligned.

- [ ] **Step 3: Commit and publish intentionally**

Stage only reviewed sample files, commit the demo and prior approved conversation-context work, and push the public sample branch or main according to its existing deployment workflow. Verify the remote commit matches local HEAD before invoking the public endpoint.

- [ ] **Step 4: Produce the before trace**

Through the currently deployed W&B Custom Runtime ingress, send the natural Seattle request without propagated runtime correlation. Record the W&B conversation URL whose visible trace contains the completion input/output but not the runtime hierarchy.

- [ ] **Step 5: Produce the after trace**

Invoke the deployed opt-in demo with one explicit, non-sensitive conversation ID through the branch-compatible context path. Run `npm run verify:e2e` or the equivalent exact query until the complete runtime-owned hierarchy is present and no duplicate ingress root exists.

- [ ] **Step 6: Capture and inspect Conversation screenshots**

Open both W&B Conversation URLs in the signed-in browser, expand the relevant timeline/tree, and capture comparable full-page images. Confirm natural user/assistant content, chronological children, no raw reasoning, and no credentials or unrelated private data.

- [ ] **Step 7: Replace the PR evidence**

Upload the new before and after images to Weave PR #7688. Remove the settings screenshots and their captions. Describe the before/after contract accurately, link the sample repository, and retain provider-switch evidence only if it remains clear and secondary.

- [ ] **Step 8: Final verification**

Confirm the PR remains a draft, the semantic title check passes, uploaded images render, the sample repository is clean, local services started for the task are stopped, and outstanding CI status is reported without claiming completion prematurely.
