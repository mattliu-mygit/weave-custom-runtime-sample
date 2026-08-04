# Weave Custom Runtime sample

A small Node.js service that exposes an OpenAI-compatible endpoint, registers
it as a W&B Weave Custom Runtime, and verifies that W&B and the runtime log the
same conversation correctly. It complements the
[W&B Custom Runtime guide](https://docs.wandb.ai/weave/guides/tools/custom-runtimes)
with a runnable endpoint and a same-conversation end-to-end check. The Weave
SDK is developed in the public [wandb/weave](https://github.com/wandb/weave)
repository.

## Prerequisites

- Node.js 20.6.0 or newer (`npm` scripts use Node's `--env-file` option)
- A [W&B account and API key](https://wandb.ai/authorize)
- A W&B project in `entity/project` form
- Access to the configured W&B Inference project and model
- A public HTTPS deployment or tunnel for registration
- A W&B Weave server version that propagates `X-Weave-Conversation-Id` to
  Custom Runtimes

## Setup and test

```bash
npm install
cp .env.example .env
# Edit .env with your own project, credentials, and runtime token.
npm test
```

Keep `.env` out of source control. The sample reads configuration only from the
process environment; it does not read `~/.netrc` or write credential state.

The required settings are:

| Variable | Purpose |
| --- | --- |
| `WANDB_API_KEY` | Authenticates Weave logging, registration, and E2E verification. |
| `WANDB_PROJECT` | Weave destination in `entity/project` form. |
| `WANDB_INFERENCE_PROJECT` | Project sent to W&B Inference for model access and billing. |
| `RUNTIME_NAME` | Stable display and registration name. |
| `RUNTIME_AUTH_TOKEN` | Shared secret required in `X-Runtime-Auth`. |

`WANDB_INFERENCE_API_KEY` defaults to `WANDB_API_KEY`. `RUNTIME_ID` defaults to
`sample-agent`, `INFERENCE_MODEL` to `openai/gpt-oss-20b`,
`INFERENCE_BASE_URL` to the public W&B Inference API, and `PORT` to `3000`.
`PUBLIC_BASE_URL` is required for registration, but not for local tests or
starting the server.

## Run and expose the endpoint

Start the server:

```bash
npm start
curl http://127.0.0.1:3000/health
```

For local development, point an HTTPS tunnel at port 3000. For a persistent
runtime, deploy `node src/server.mjs` behind HTTPS and inject the same
environment variables through the deployment platform. Set `PUBLIC_BASE_URL`
to its public origin or path prefix, without `/v1`; the registration script
appends `/v1`, and Weave calls `/v1/chat/completions`. The URL must not contain
credentials, a query, or a fragment.

The health route is intentionally unauthenticated. Completion requests require
the exact `X-Runtime-Auth` value configured in `.env`.

## Register and use it

Keep the server reachable, then run:

```bash
npm run register
```

Registration replaces the complete configuration for the same `RUNTIME_NAME`,
so re-running the command is safe. It registers one selector:

```text
custom::<RUNTIME_NAME>::<RUNTIME_ID>
```

Open the Playground in the same `WANDB_PROJECT`, select the runtime under
**Custom Runtimes**, and send a message. The registered headers contain only
the static `X-Runtime-Auth`; the W&B server supplies
`X-Weave-Conversation-Id` for each tracked request.

## Two-sided logging

One Playground request produces two traces, joined by one conversation ID:

```text
W&B tracked /completions/create
  └─ ingress chat span             trace A
       │ X-Weave-Conversation-Id
       ▼
public runtime /v1/chat/completions
  └─ invoke_agent Turn            trace B
       └─ chat LLM span           trace B

conversation_id is the same across trace A and trace B; trace_id is not.
```

W&B logs the tracked ingress completion. The runtime separately logs its own
Turn and downstream LLM span. They remain separate traces because the runtime
receives conversation context, not the W&B ingress trace context.

Direct calls without `X-Weave-Conversation-Id` still work, but the runtime
generates a new conversation ID for them. That is useful for local testing; it
does not prove the W&B-to-runtime propagation path.

## Verify the complete path

After registration and deployment:

```bash
npm run verify:e2e
```

The verifier generates one conversation ID and gives the tracked completion
request and the subsequent span polling up to 60 seconds each. It succeeds only
when it finds the exact W&B ingress span and a distinct root runtime Turn trace
with the successful W&B Inference child LLM span for the tracked response. The
sample's report contains the conversation URL and those three span IDs, never
credentials. The Weave SDK may also emit its normal project and retry status
output.

## Troubleshooting

- **Registration rejects `PUBLIC_BASE_URL`:** use public HTTPS and remove
  credentials, query parameters, fragments, and the trailing `/v1`.
- **Runtime returns 401:** make sure the registered `X-Runtime-Auth` value
  matches the deployed `RUNTIME_AUTH_TOKEN`, then re-run registration.
- **Runtime returns 502:** check inference credentials, the
  `WANDB_INFERENCE_PROJECT`, model access, and outbound network access.
- **Playground cannot reach the runtime:** verify the public deployment and
  `/health`, and ensure the platform can reach the HTTPS endpoint.
- **E2E completion succeeds but polling times out:** confirm the runtime logs
  to the same `WANDB_PROJECT`. The W&B server must propagate the tracked
  request's `X-Weave-Conversation-Id`; older server versions without that
  behavior create separate conversations and cannot pass this verification.

## Cleanup

In the W&B project UI, open the Custom Runtimes configuration and delete this
runtime. That removes the selector from new Playground requests. Stop or remove
the public deployment separately. Existing trace data is retained according to
the project's normal retention and deletion controls.

## Security notes

- Use a long, random `RUNTIME_AUTH_TOKEN`, rotate it if exposed, and serve only
  over HTTPS. Static header authentication is shared endpoint authentication;
  it does not carry an end user's identity or permissions.
- Never put API keys or runtime tokens in URLs, logs, commits, images, or issue
  reports. Registration sends `X-Runtime-Auth` to W&B as endpoint
  configuration, so treat access to that configuration as sensitive.
- Requests and model responses are logged to the configured Weave project.
  Do not send content that the project is not authorized to retain.
- `X-Weave-Conversation-Id` is correlation metadata, not authorization. The
  server validates it before using it as trace context.

## License

MIT. See [LICENSE](LICENSE).
