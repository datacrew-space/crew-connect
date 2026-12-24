# OpenAI Tools Example

These examples convert the local action catalog into OpenAI function tools.

Start the local runtime:

```bash
export OOMOL_CONNECT_ADMIN_TOKEN="$(openssl rand -hex 32)"
export OOMOL_CONNECT_ENCRYPTION_KEY="$(openssl rand -hex 32)"
export OOMOL_CONNECT_RUNTIME_TOKEN="$(openssl rand -hex 32)"
npm run dev
```

The server requires bearer tokens. Set `OOMOL_CONNECT_ADMIN_TOKEN` when listing `/api` actions.
Set `OOMOL_CONNECT_RUNTIME_TOKEN` when running action calls through `/v1`.

Print the tool definitions sent to the OpenAI Responses API:

```bash
node examples/openai-tools/list-tools.ts
```

Run a Hacker News tool call loop through the OpenAI Responses API:

```bash
OPENAI_API_KEY=sk-... OPENAI_MODEL=gpt-... node examples/openai-tools/run-hackernews.ts
```
