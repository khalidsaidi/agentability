# Publishing an existing OpenAPI document where the check looks

Use this only when the site has a public API and already keeps an OpenAPI or
Swagger document for it. The check requests `/.well-known/openapi.json` and
`/openapi.json`, follows redirects, and needs JSON whose top level has an
`openapi` or `swagger` key. A YAML document does not count: convert it to JSON
in the build.

Best: have the build copy the real document into the static folder as
`openapi.json`, so it cannot drift from the API.

When the document is already served at another URL, redirect to it. Replace
`/api/openapi.json` with the real location.

Netlify, in `_redirects` in the publish folder:

```
/openapi.json  /api/openapi.json  302
```

Vercel, in `vercel.json`:

```json
{ "redirects": [{ "source": "/openapi.json", "destination": "/api/openapi.json", "permanent": false }] }
```

Firebase Hosting, in `firebase.json` under `hosting`:

```json
{ "redirects": [{ "source": "/openapi.json", "destination": "/api/openapi.json", "type": 302 }] }
```
