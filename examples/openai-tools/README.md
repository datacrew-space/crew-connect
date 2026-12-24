# OpenAI Tools Example

These examples convert the local action catalog into OpenAI function tools.

Start the local runtime:

```bash
export OOMOL_CONNECT_ADMIN_TOKEN="$(openssl rand -hex 32)"
export OOMOL_CONNECT_ENCRYPTION_KEY="$(openssl rand -hex 32)"
npm run dev
```

Then create a stored runtime token for one owner. Only a stored token can use connections and run actions:

```bash
curl -s -X POST http://localhost:3000/api/runtime-tokens \
  -H "authorization: Bearer $OOMOL_CONNECT_ADMIN_TOKEN" \
  -H "x-oo-connector-owner: local-admin" \
  -H "content-type: application/json" \
  -d '{"name":"examples","allowedActions":["*"],"blockedActions":[],"allowedProxies":[],"allowedConnections":[]}'
export OOMOL_CONNECT_RUNTIME_TOKEN="<the token from that response>"
```

Export it only in the shell that sends requests. A server started with `OOMOL_CONNECT_RUNTIME_TOKEN` set treats
that value as its static runtime token, which has no owner, so the token's requests answer
`403 connection_owner_required`. Run `unset OOMOL_CONNECT_RUNTIME_TOKEN` before starting the server in such a shell.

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
