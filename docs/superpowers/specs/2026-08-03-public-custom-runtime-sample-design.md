# Public Custom Runtime Sample Design

## Goal

Provide a small, inspectable Node.js example that a customer can run and
register as a W&B Weave Custom Runtime. The example demonstrates the complete
conversation-correlation contract: W&B logs the tracked completion ingress,
the runtime logs its own Turn and LLM spans, and both sides use the same
conversation ID while retaining separate trace identities.

The [README](../../../README.md) is the operational source of truth for setup,
configuration, deployment, registration, verification, troubleshooting, and
cleanup.

## Observable behavior

The service exposes an unauthenticated health endpoint and an authenticated
OpenAI-compatible chat-completions endpoint with JSON and streaming responses.
The runtime accepts one configured logical runtime ID and invokes one
configuration-owned downstream inference endpoint and model.

For a tracked request:

1. W&B establishes the conversation ID and records the ingress completion.
2. W&B sends the URL-encoded ID in `X-Weave-Conversation-Id`.
3. The runtime validates and decodes the header exactly once.
4. The runtime records a root `invoke_agent` Turn and child `chat` span using
   that conversation ID, invokes inference, and flushes telemetry.
5. W&B presents both independent traces in the same conversation.

A direct request without the context header generates and returns a new
conversation ID. This supports local endpoint testing but is not proof of the
tracked W&B propagation path.

## Component boundaries

- Configuration owns environment parsing, defaults, and URL validation.
- The HTTP server owns routes, authentication, request limits, protocol
  validation, safe errors, and response framing.
- The runtime owns downstream inference and its Weave telemetry lifecycle.
- Registration converts validated configuration into one complete desired
  Custom Runtime registration.
- E2E verification owns the tracked ingress call and bounded observation of
  the expected cross-trace span topology.

The executable paths dynamically load the public Weave JavaScript SDK. Module
imports remain offline and side-effect free, which keeps unit tests deterministic
through injected clients, fetch implementations, and polling.

## Correlation and trace identity

Conversation identity and trace identity serve different purposes. The W&B
ingress completion and the runtime Turn must share `conversation_id`, but the
runtime does not receive or reuse the ingress trace context. Its Turn therefore
starts a distinct trace, and its LLM span is a child in that runtime trace.

The live verifier bounds both the tracked request and span polling. It retries
transient query failures, but stops safely on detectable permanent client
errors. It requires all of the following before reporting success:

- a non-empty completion with response, conversation, span, and trace IDs;
- the exact W&B ingress span named by the response;
- a distinct non-error root `invoke_agent` trace with the configured runtime
  name; and
- a child `chat` span in that runtime trace with the configured downstream
  model, `wandb-inference` provider, the tracked provider response ID, and a
  non-error status.

The ingress, Turn, and LLM span IDs must be distinct. The sample controls only
its own report lines; normal SDK initialization or retry status output remains
SDK-owned.

## Security and privacy boundaries

- Completion access uses a static `X-Runtime-Auth` value over HTTPS. The
  registration never configures `X-Weave-Conversation-Id`; W&B owns that
  request-specific header.
- Public registration URLs cannot contain credentials, queries, or fragments.
- Request bodies and downstream calls are bounded. Errors do not expose
  credentials, downstream bodies, stack traces, or configuration values.
- Conversation IDs are untrusted metadata. They are length-bounded, reject
  malformed encoding and control characters, and are not used for filesystem,
  command, URL, or authorization decisions.
- API keys and runtime tokens remain process configuration. Scripts do not
  read credential files, persist state, or print credentials.
- The runtime records final inputs, outputs, usage, and span structure, but not
  model reasoning content.

## Deliberate scope

The sample demonstrates a single runtime, model selector, and static endpoint
credential. It does not implement general identity propagation, private
networking, deployment automation, multi-model routing, or automatic resource
cleanup. Registration is stable and explicit; cleanup remains a user action in
the W&B UI.

Offline tests cover configuration, context parsing, runtime telemetry,
downstream JSON/SSE behavior, HTTP boundaries, registration, and E2E
orchestration. A live E2E additionally requires a public deployment and a W&B
server version that propagates `X-Weave-Conversation-Id`.
