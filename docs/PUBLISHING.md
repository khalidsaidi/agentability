# Publishing the MCP server

The MCP server at `https://agentability.org/mcp` is listed in the official
[MCP Registry](https://registry.modelcontextprotocol.io/) as
`org.agentability/agentability`.

## Files that carry the version

These three must say the same version:

| File | Where it ends up |
|---|---|
| `server.json` (repo root) | The registry entry. `mcp-publisher publish` reads it. |
| `functions/src/index.ts` (`buildMcpServer`) | `serverInfo.version` in the server's answer to `initialize`. |
| `scripts/site/mcp-server-card.json` | Served at `/.well-known/mcp/server-card.json`. |

`integrations/chatgpt/plugin.json` is a separate package for the ChatGPT
directory and has its own version.

## How each one goes live

- **Server card**: `npm run build` copies it into the site, and
  `.github/workflows/deploy.yml` deploys the site (Firebase Hosting only) on
  every push to `main`.
- **MCP function**: no workflow deploys Cloud Functions; the workflows all run
  `firebase-tools deploy --only hosting`. The owner deploys the `mcp` function
  by hand with the Firebase CLI (`firebase deploy --only functions:mcp`).
  `firebase.json` builds `functions/` before a deploy. Until that is done, the
  live server keeps reporting the version it was last deployed with.
- **Registry entry**: published by hand, as below. No workflow does it.

## Publishing a new version to the registry

The registry does not allow a published version to be changed, so every change
to `server.json` needs a new version number in all three files above.

The `org.agentability` namespace is proven over HTTP: the public key is in
`scripts/site/mcp-registry-auth`, which the site serves at
`https://agentability.org/.well-known/mcp-registry-auth`. The matching private
key is held by the owner and is not in this repository. Never commit it.

This is the HTTP authentication method of `mcp-publisher`, as described in the
[registry's authentication guide](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/authentication.mdx).
Run it from the repo root, where `server.json` is:

```bash
mcp-publisher login http --domain agentability.org --private-key <key held by the owner>
mcp-publisher publish
```

The key is the private key as a hex string. `mcp-publisher` also reads it from
the `MCP_PRIVATE_KEY` environment variable or from a file given with
`--private-key-file`, either of which keeps it off the command line.

Check the result:

```bash
curl "https://registry.modelcontextprotocol.io/v0/servers?search=org.agentability"
```
