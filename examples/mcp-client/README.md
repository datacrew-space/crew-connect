# MCP Client Example

Start the local runtime:

```bash
export OOMOL_CONNECT_ADMIN_TOKEN="$(openssl rand -hex 32)"
export OOMOL_CONNECT_ENCRYPTION_KEY="$(openssl rand -hex 32)"
export OOMOL_CONNECT_RUNTIME_TOKEN="$(openssl rand -hex 32)"
npm run dev
```

The runtime requires a bearer token. Set `OOMOL_CONNECT_RUNTIME_TOKEN` when running this example.

List the MCP-style tools derived from the local action catalog:

```bash
node examples/mcp-client/list-tools.ts
```
