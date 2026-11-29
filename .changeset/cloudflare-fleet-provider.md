---
"@emdash-cms/cloudflare": minor
---

Adds `@emdash-cms/cloudflare/fleet`, the Cloudflare provider for `emdash-fleet`. It gives each site of a fleet its own Worker, D1 database, R2 bucket, KV namespace for sessions, Cron Trigger and custom domain, and reads its token from `CLOUDFLARE_API_TOKEN`.

```ts
import { cloudflare } from "@emdash-cms/cloudflare/fleet";
import { defineFleet } from "@emdash-cms/fleet";

export default defineFleet({
	name: "example-agency",
	provider: cloudflare({ accountId: "0123456789abcdef0123456789abcdef", d1Location: "weur" }),
	defaults: { layout: "shared", project: "./site" },
	sites: { bakery: { url: "https://bakery.example.com" } },
});
```

For a `shared` site, the provider deploys with the project's own Wrangler from a config it generates per site. For a `repo` site, it writes the site's name, resources and custom domain into the `wrangler.jsonc` or `wrangler.json` of the site's repository and keeps the file's comments. A template with a `wrangler.toml`, a `cloudflare.config.ts` or `env` sections in its Wrangler config stops `emdash-fleet provision` with that reason.

The provider paces its requests against the Cloudflare API's limit of 1,200 requests per five minutes. It needs `@emdash-cms/fleet`, an optional peer dependency, and runs on the operator's machine or in CI, not in a Worker.

The token needs permission to manage Workers, D1, R2 and KV on the account, and Workers routes on each site's zone. The account needs a zone for each site's hostname. A project that binds a Vectorize index, an AI Search namespace, a Hyperdrive configuration, a queue or an Analytics Engine dataset has to list that binding in the site's `sharedBindings`: the provider can't create those for each site, and stops instead of letting every site use the same one.
