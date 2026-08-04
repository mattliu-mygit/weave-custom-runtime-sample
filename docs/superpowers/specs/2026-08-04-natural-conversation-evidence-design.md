# Natural Custom Runtime Conversation Evidence

## Goal

Demonstrate the customer-visible purpose of Custom Runtime conversation context with two comparable W&B Conversation views:

- Before: W&B records only the Playground completion input and final output in the conversation while runtime telemetry is uncorrelated.
- After: the Custom Runtime owns the trace and records its complete observable workflow under the W&B-managed conversation ID.

The evidence must use a natural multi-turn request and real runtime-emitted spans. It must not fabricate UI state or expose credentials, private W&B implementation details, or raw model chain-of-thought.

## Runtime behavior

The public sample gains an opt-in demonstration workflow. Default requests remain the current OpenAI-compatible pass-through so the sample stays useful as a minimal Custom Runtime.

When explicitly enabled, the demonstration performs one coherent planning task and records:

1. A root runtime Turn containing the user request and final response.
2. A planning LLM span.
3. A deterministic local Tool span.
4. A researcher SubAgent span containing its own LLM and Tool children.
5. A final synthesis LLM span whose output becomes the completion response.

Local tools use bundled deterministic data. This keeps the demonstration repeatable and avoids adding credentials or another network dependency. Downstream LLM calls continue to use the configured W&B Inference model.

The demo is isolated behind explicit configuration and cannot be activated accidentally by ordinary prompt text.

## Conversation context

The runtime decodes the server-owned `X-Weave-Conversation-Id` header and passes the resulting value to the Weave Session SDK. Every Turn, LLM, Tool, and SubAgent span created for the request therefore belongs to the same conversation.

W&B remains responsible only for establishing, propagating, and returning the conversation ID for an explicit `custom::` request. The runtime remains responsible for emitting its trace. The W&B completion ingress span must remain suppressed so the final conversation contains one authoritative runtime-owned trace rather than duplicate roots.

## Reasoning context and privacy

Assistant `reasoning_content` is compatibility context, not a trace payload:

- Incoming assistant `reasoning_content` is accepted and forwarded unchanged to downstream inference.
- Non-streaming and streaming response fields from downstream inference are forwarded to the caller unchanged.
- Raw reasoning fields and reasoning/thinking parts are excluded from telemetry by default.
- Trace spans describe observable model, tool, and subagent activity without storing private chain-of-thought.

Tests must cover inbound multi-turn reasoning, outbound JSON reasoning, outbound streaming reasoning, and telemetry redaction.

## Screenshot evidence

The before and after screenshots use the same natural request and W&B project. Each screenshot shows the Conversation view and enough surrounding UI to establish that it is real W&B data.

The before screenshot shows a usable conversation containing the user input and final assistant output, but only the W&B-owned completion-level trace. Its caption explains that runtime work is not correlated into this conversation.

The after screenshot shows the same user intent and final answer plus the runtime-owned chronological tree: Turn, planning LLM, Tool, nested SubAgent work, and final synthesis LLM. Raw reasoning text is not shown.

The existing settings screenshots are removed from the Weave draft PR. A third screenshot may show the provider-switch check only if it adds clear evidence and does not distract from the before/after comparison.

## Verification

- Unit tests prove opt-in isolation, span hierarchy, success/failure closure, and reasoning handling.
- The sample repository's complete test and lint commands pass.
- An end-to-end check verifies one conversation ID across the runtime-owned hierarchy and rejects a duplicate W&B ingress root.
- The resulting Conversation URLs are opened in W&B and visually inspected before screenshots are attached to the draft PR.
- No secret values, internal source, private endpoints, or customer data appear in source, logs, screenshots, or the public repository.

## Cleanup

Temporary traces and screenshot files stay outside the repository. The README documents only the reusable opt-in demo and the reasoning privacy boundary. Superseded screenshots are removed from the PR description rather than retained as historical evidence.
