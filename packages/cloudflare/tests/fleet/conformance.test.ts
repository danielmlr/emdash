import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describeProviderConformance } from "@emdash-cms/fleet/conformance";

import {
	name as packageName,
	version as packageVersion,
} from "../../package.json" with { type: "json" };
import { createCloudflareProvider } from "../../src/fleet/provider.js";
import { FakeCloudflare } from "./fake-cloudflare.js";

describeProviderConformance("Cloudflare", {
	async create() {
		const account = new FakeCloudflare();
		// A clock that only waiting moves, so a wait for the request budget takes no time.
		let time = Date.UTC(2026, 0, 1);
		return {
			provider: createCloudflareProvider(
				{ accountId: account.accountId },
				{
					fetch: account.fetch,
					now: () => time,
					sleep: async (milliseconds) => {
						time += milliseconds;
					},
					runWrangler: account.runWrangler,
				},
			),
			env: { CLOUDFLARE_API_TOKEN: account.token },
			fetchSite: account.siteFetch,
			siteUrl: (key) => `https://${key}.example.com`,
			async prepareProject(projectDir, build) {
				const installed = join(projectDir, "node_modules", packageName);
				await mkdir(installed, { recursive: true });
				await writeFile(
					join(installed, "package.json"),
					JSON.stringify({ name: packageName, version: packageVersion }),
				);
				await mkdir(join(projectDir, "dist", "server"), { recursive: true });
				await writeFile(
					join(projectDir, "dist", "server", "wrangler.json"),
					JSON.stringify({
						name: "shared-project",
						main: "entry.mjs",
						compatibility_date: "2026-01-01",
						assets: { directory: "../client", binding: "ASSETS" },
						d1_databases: [{ binding: "DB", database_name: "shared-project" }],
						r2_buckets: [{ binding: "MEDIA", bucket_name: "shared-project-media" }],
						kv_namespaces: [
							{ binding: "SESSION" },
							{ binding: build.otherStorage, id: "0f2ac74b498b48028cb68387c421e279" },
						],
					}),
				);
			},
			async prepareRepositoryProject(projectDir, build) {
				await writeFile(
					join(projectDir, "wrangler.jsonc"),
					`{
	// The site's own Wrangler config, as a template holds it
	"name": "template-site",
	"main": "./src/worker.ts",
	"d1_databases": [{ "binding": "DB", "database_name": "template-site" }],
	"r2_buckets": [{ "binding": "MEDIA", "bucket_name": "template-site-media" }],
	"kv_namespaces": [{ "binding": "${build.otherStorage}" }],
}
`,
				);
			},
			exhaustSchedules() {
				account.cronTriggerLimit = 0;
			},
			cleanup() {
				account.close();
			},
		};
	},
});
