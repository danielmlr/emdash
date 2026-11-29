import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deploy, resolveFleetConfig } from "@emdash-cms/fleet";
import { writeProjectFixture } from "@emdash-cms/fleet/conformance";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { version } from "../../package.json" with { type: "json" };
import { createCloudflareProvider } from "../../src/fleet/provider.js";
import { FakeCloudflare } from "./fake-cloudflare.js";

describe("deploy on Cloudflare", () => {
	let root: string;
	let account: FakeCloudflare;

	beforeEach(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), "emdash-fleet-cloudflare-")));
		account = new FakeCloudflare();
		await writeProjectFixture(join(root, "site"));
	});

	afterEach(async () => {
		account.close();
		await rm(root, { recursive: true, force: true });
	});

	it("stops before any request when the project has another version of @emdash-cms/cloudflare installed", async () => {
		const installed = join(root, "site", "node_modules", "@emdash-cms", "cloudflare");
		await mkdir(installed, { recursive: true });
		await writeFile(
			join(installed, "package.json"),
			JSON.stringify({ name: "@emdash-cms/cloudflare", version: "0.9.0" }),
		);
		const fleet = resolveFleetConfig(
			{
				name: "agency",
				provider: createCloudflareProvider(
					{ accountId: account.accountId },
					{
						fetch: account.fetch,
						now: () => 0,
						sleep: async () => {},
						runWrangler: account.runWrangler,
					},
				),
				defaults: { layout: "shared", project: "./site" },
				sites: { bakery: { url: "https://bakery.example.com" } },
			},
			join(root, "fleet.config.ts"),
		);

		await expect(
			deploy(fleet, { select: { all: true }, env: { CLOUDFLARE_API_TOKEN: account.token } }),
		).rejects.toMatchObject({
			code: "PROVIDER_VERSION_MISMATCH",
			message: expect.stringContaining(
				`@emdash-cms/cloudflare ${version}, and the project in ${join(root, "site")} has @emdash-cms/cloudflare 0.9.0 installed`,
			),
		});
		expect(account.calls).toEqual([]);
	});
});
