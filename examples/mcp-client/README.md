# MCP Client Example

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

The runtime requires a bearer token. Set `OOMOL_CONNECT_RUNTIME_TOKEN` when running this example.

List the MCP-style tools derived from the local action catalog:

```bash
node examples/mcp-client/list-tools.ts
```
