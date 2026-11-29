import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
	FleetProviderError,
	resolveFleetConfig,
	siteSpec,
	type FleetProvider,
	type LoadedFleet,
	type ProviderContext,
	type SiteEntry,
	type SiteSpec,
} from "@emdash-cms/fleet";
import { FIXTURE_VERSION, writeProjectFixture } from "@emdash-cms/fleet/conformance";
import { parse as parseJsonc } from "jsonc-parser";
import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	createCloudflareProvider,
	defaultDependencies,
	type CloudflareFleetOptions,
} from "../../src/fleet/provider.js";
import { FakeCloudflare, type RecordedCall } from "./fake-cloudflare.js";

const SESSION_NAMESPACE = "0f2ac74b498b48028cb68387c421e279";

async function failureOf(work: Promise<unknown>): Promise<Error & { code?: string }> {
	try {
		await work;
	} catch (error) {
		if (error instanceof Error) return error;
	}
	throw new Error("expected the operation to fail");
}

describe("the Cloudflare fleet provider", () => {
	let root: string;
	let account: FakeCloudflare;
	/** A clock that only waiting moves. */
	let time: number;
	let waits: number[];
	let sentAt: number[];

	beforeEach(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), "emdash-fleet-cloudflare-")));
		account = new FakeCloudflare();
		time = Date.UTC(2026, 10, 28, 9);
		waits = [];
		sentAt = [];
		await writeProjectFixture(join(root, "site"));
		await writeBuildConfig({});
	});

	afterEach(async () => {
		account.close();
		await rm(root, { recursive: true, force: true });
	});

	async function writeBuildConfig(extra: Record<string, unknown>): Promise<void> {
		await mkdir(join(root, "site", "dist", "server"), { recursive: true });
		await writeFile(
			join(root, "site", "dist", "server", "wrangler.json"),
			JSON.stringify({
				name: "shared-project",
				main: "entry.mjs",
				compatibility_date: "2026-01-01",
				compatibility_flags: ["nodejs_compat"],
				assets: { directory: "../client", binding: "ASSETS" },
				d1_databases: [{ binding: "DB", database_name: "shared-project" }],
				r2_buckets: [{ binding: "MEDIA", bucket_name: "shared-project-media" }],
				kv_namespaces: [{ binding: "SESSION" }],
				vars: { PUBLIC_REGION: "eu" },
				routes: [{ pattern: "www.shared-project.example.com", custom_domain: true }],
				...extra,
			}),
		);
	}

	function provider(
		options: Partial<CloudflareFleetOptions> = {},
		context: Partial<ProviderContext> = {},
		runWrangler = account.runWrangler,
	): FleetProvider {
		return createCloudflareProvider(
			{ accountId: account.accountId, ...options },
			{
				fetch: async (input, init) => {
					sentAt.push(time);
					return account.fetch(input, init);
				},
				now: () => time,
				sleep: async (milliseconds) => {
					waits.push(milliseconds);
					time += milliseconds;
				},
				runWrangler,
			},
		).withContext({
			env: { CLOUDFLARE_API_TOKEN: account.token },
			fleetDir: root,
			processEnv: { PATH: "/usr/bin" },
			dryRun: false,
			log: () => {},
			...context,
		});
	}

	function fleet(sites: Record<string, Partial<SiteEntry>> = { bakery: {} }): LoadedFleet {
		return resolveFleetConfig(
			{
				name: "agency",
				defaults: { layout: "shared", project: "./site" },
				sites: Object.fromEntries(
					Object.entries(sites).map(([key, entry]) => [
						key,
						{ url: `https://${key}.example.com`, ...entry },
					]),
				),
			},
			join(root, "fleet.config.ts"),
		);
	}

	function spec(key = "bakery", sites?: Record<string, Partial<SiteEntry>>): SiteSpec {
		const loaded = fleet(sites ?? { [key]: {} });
		return siteSpec(
			loaded,
			loaded.sites.find((site) => site.key === key)!,
		);
	}

	const build = () => ({ projectDir: join(root, "site"), version: FIXTURE_VERSION });

	async function createStorage(cloudflare: FleetProvider, site: SiteSpec): Promise<void> {
		await cloudflare.ensureDatabase(site);
		await cloudflare.ensureMediaStorage(site);
		await cloudflare.ensureSessionStore(site);
		await cloudflare.ensureOtherStorage(site, build());
	}

	async function deployed(cloudflare: FleetProvider, site: SiteSpec) {
		await createStorage(cloudflare, site);
		const config = await cloudflare.writeDeployConfig(site, build());
		return { config, ...(await cloudflare.deploy(site, config.path)) };
	}

	function changes(): Pick<RecordedCall, "method" | "path" | "body">[] {
		return account.changes().map(({ method, path, body }) => ({ method, path, body }));
	}

	const accountPath = () => `/accounts/${account.accountId}`;

	describe("requests", () => {
		it("creates each resource with the site's name and the configured location", async () => {
			const cloudflare = provider({ d1Location: "weur" });
			const site = spec();

			await createStorage(cloudflare, site);

			expect(changes()).toEqual([
				{
					method: "POST",
					path: `${accountPath()}/d1/database`,
					body: { name: "emdash-bakery", primary_location_hint: "weur" },
				},
				{
					method: "POST",
					path: `${accountPath()}/r2/buckets`,
					body: { name: "emdash-bakery-media", locationHint: "weur" },
				},
				{
					method: "POST",
					path: `${accountPath()}/storage/kv/namespaces`,
					body: { title: "emdash-bakery-session" },
				},
			]);
			expect(new Set(account.calls.map((call) => call.authorization))).toEqual(
				new Set([`Bearer ${account.token}`]),
			);
		});

		it("gives the bucket its own location, and sends no hint when none is configured", async () => {
			await createStorage(provider({ d1Location: "weur", r2Location: "eeur" }), spec());
			await createStorage(provider(), spec("corner"));

			const bodies = changes().map((call) => call.body);
			expect(bodies).toContainEqual({ name: "emdash-bakery-media", locationHint: "eeur" });
			expect(bodies).toContainEqual({ name: "emdash-corner" });
			expect(bodies).toContainEqual({ name: "emdash-corner-media" });
		});

		it("uses a resource that exists under the site's exact name, and creates none", async () => {
			const first = provider();
			await createStorage(first, spec("bakery-two"));
			const existing = await first.ensureDatabase(spec());
			const created = changes().length;

			const again = await provider().ensureDatabase(spec());

			expect(again).toEqual({ ...existing, created: false });
			expect(again.id).not.toBe((await first.ensureDatabase(spec("bakery-two"))).id);
			expect(changes()).toHaveLength(created);
		});

		it("uses the resource another run created between its lookup and its create", async () => {
			const racing = provider();
			const site = spec();
			account.failNext(
				(call) => call.method === "POST" && call.path.endsWith("/d1/database"),
				() => {
					account.createDatabase("emdash-bakery");
					return Response.json(
						{
							success: false,
							errors: [{ code: 7502, message: "A database with that name already exists" }],
							messages: [],
							result: null,
						},
						{ status: 400 },
					);
				},
			);

			const ref = await racing.ensureDatabase(site);

			expect(ref).toMatchObject({ name: "emdash-bakery", created: false });
			expect(account.databases.size).toBe(1);
		});

		it("takes a new resource's ID from the answer to its creation, before the list shows it", async () => {
			const emptyList = () =>
				Response.json({ success: true, errors: [], messages: [], result: [], result_info: {} });
			account.failNext(
				(call) =>
					call.method === "GET" && call.path.endsWith("/d1/database") && account.databases.size > 0,
				emptyList,
			);
			account.failNext(
				(call) =>
					call.method === "GET" &&
					call.path.endsWith("/storage/kv/namespaces") &&
					account.namespaces.size > 0,
				emptyList,
			);
			const cloudflare = provider();

			const database = await cloudflare.ensureDatabase(spec());
			const sessions = await cloudflare.ensureSessionStore(spec());

			expect(database).toMatchObject({ created: true, id: [...account.databases.keys()][0] });
			expect(sessions).toMatchObject({ created: true, id: [...account.namespaces.keys()][0] });
		});

		it("attaches the hostname as a custom domain on its zone, and sets the Cron Trigger", async () => {
			const cloudflare = provider();
			const site = spec("shop", { shop: { url: "https://shop.bakery.example.com" } });
			await deployed(cloudflare, site);
			const before = changes().length;

			await cloudflare.removeSchedule(site);
			await cloudflare.ensureSchedule(site);
			await cloudflare.attachDomain(site);

			expect(changes().slice(before)).toEqual([
				{ method: "PUT", path: `${accountPath()}/workers/scripts/emdash-shop/schedules`, body: [] },
				{
					method: "PUT",
					path: `${accountPath()}/workers/scripts/emdash-shop/schedules`,
					body: [{ cron: "* * * * *" }],
				},
				{
					method: "PUT",
					path: `${accountPath()}/workers/domains`,
					body: {
						hostname: "shop.bakery.example.com",
						service: "emdash-shop",
						zone_id: "zone-example-com",
						environment: "production",
					},
				},
			]);
		});

		it("stops at a hostname the account has no zone for", async () => {
			const site = spec("shop", { shop: { url: "https://shop.example.org" } });

			await expect(provider().attachDomain(site)).rejects.toThrow(
				"The account has no zone for shop.example.org",
			);
			expect(changes()).toEqual([]);
		});

		it("uploads a seed's media to the site's bucket with its content type", async () => {
			const cloudflare = provider();
			const site = spec();
			await cloudflare.ensureMediaStorage(site);
			const storage = await cloudflare.connectMediaStorage(site);

			await storage.upload({
				key: "seed/hero image.png",
				body: new Uint8Array([137, 80, 78, 71]),
				contentType: "image/png",
			});

			const upload = account.calls.find((call) => call.method === "PUT")!;
			expect(upload.path).toBe(
				`${accountPath()}/r2/buckets/emdash-bakery-media/objects/seed/hero image.png`,
			);
			expect(upload.contentType).toBe("image/png");
			expect(account.buckets.get("emdash-bakery-media")?.get("seed/hero image.png")).toEqual(
				new Uint8Array([137, 80, 78, 71]),
			);
		});
	});

	describe("limits", () => {
		it("counts the account's Workers and the custom domains on the site's zone", async () => {
			const cloudflare = provider();
			await deployed(cloudflare, spec("corner"));
			await cloudflare.attachDomain(spec("corner"));

			expect(await cloudflare.checkLimits(spec())).toEqual({
				ok: true,
				limits: [
					{ name: "Workers", used: 1, limit: 500 },
					{ name: "custom domains on example.com", used: 1, limit: 100 },
				],
			});
		});

		it("says a new site doesn't fit a full account, and that an existing one still does", async () => {
			const cloudflare = provider({ limits: { workers: 1 } });
			await deployed(cloudflare, spec("corner"));

			expect((await cloudflare.checkLimits(spec())).ok).toBe(false);
			expect((await cloudflare.checkLimits(spec("corner"))).ok).toBe(true);
		});

		it("says a new hostname doesn't fit a zone that is full", async () => {
			const cloudflare = provider({ limits: { customDomainsPerZone: 1 } });
			await deployed(cloudflare, spec("corner"));
			await cloudflare.attachDomain(spec("corner"));

			expect(await cloudflare.checkLimits(spec())).toMatchObject({
				ok: false,
				limits: [{ name: "Workers" }, { name: "custom domains on example.com", used: 1, limit: 1 }],
			});
		});

		it("reads a zone's custom domains with one request, however many there are", async () => {
			for (let index = 0; index < 100; index++) {
				account.attachDomain(`site-${index}.example.com`, "another-worker", "zone-example-com");
			}

			const report = await provider().checkLimits(spec());

			expect(report).toMatchObject({ ok: false, limits: [{}, { used: 100, limit: 100 }] });
			expect(account.calls.filter((call) => call.path.endsWith("/workers/domains"))).toHaveLength(
				1,
			);
		});

		it("stops at a hostname that is attached to another Worker, and leaves it there", async () => {
			const cloudflare = provider();
			await deployed(cloudflare, spec("corner"));
			await deployed(cloudflare, spec());
			account.attachDomain("bakery.example.com", "emdash-corner", "zone-example-com");

			for (const refused of [cloudflare.checkLimits(spec()), cloudflare.attachDomain(spec())]) {
				// oxlint-disable-next-line no-await-in-loop -- two calls, one after the other
				expect((await failureOf(refused)).message).toContain(
					"bakery.example.com is attached to the Worker emdash-corner",
				);
			}
			expect(Array.from(account.domains.values(), (domain) => domain.service)).toEqual([
				"emdash-corner",
			]);
		});
	});

	describe("the request budget", () => {
		function mostInAnyWindow(windowMs: number): number {
			return Math.max(
				...sentAt.map(
					(start) => sentAt.filter((sent) => sent >= start && sent < start + windowMs).length,
				),
			);
		}

		it("never sends more requests in a window than the budget allows", async () => {
			const cloudflare = provider({ requestBudget: { requests: 4, windowSeconds: 60 } });

			await deployed(cloudflare, spec());

			expect(sentAt.length).toBeGreaterThan(8);
			expect(mostInAnyWindow(60_000)).toBeLessThanOrEqual(4);
			expect(waits.length).toBeGreaterThan(0);
		});

		it("doesn't wait while the budget has room", async () => {
			await deployed(provider(), spec());

			expect(waits).toEqual([]);
		});

		it("counts the D1 queries and the uploads against the same budget", async () => {
			const cloudflare = provider({ requestBudget: { requests: 3, windowSeconds: 60 } });
			const site = spec();
			await cloudflare.ensureDatabase(site);
			await cloudflare.ensureMediaStorage(site);
			sentAt.length = 0;

			const db = await cloudflare.connectDatabase(site);
			await db
				.selectFrom("sqlite_master" as never)
				.selectAll()
				.execute();
			await db
				.selectFrom("sqlite_master" as never)
				.selectAll()
				.execute();
			await db.destroy();
			const storage = await cloudflare.connectMediaStorage(site);
			await storage.upload({ key: "a.txt", body: new Uint8Array([1]), contentType: "text/plain" });
			await storage.upload({ key: "b.txt", body: new Uint8Array([2]), contentType: "text/plain" });

			expect(sentAt.length).toBeGreaterThanOrEqual(5);
			expect(mostInAnyWindow(60_000)).toBeLessThanOrEqual(3);
		});

		it("sets requests aside for the migration process before it starts", async () => {
			const cloudflare = provider({ requestBudget: { requests: 700, windowSeconds: 300 } });
			const site = spec();
			await cloudflare.ensureDatabase(site);

			await cloudflare.beforeMigrate!(site, { pending: 90, total: 90 });
			expect(waits).toEqual([]);
			await cloudflare.ensureMediaStorage(site);
			await cloudflare.beforeMigrate!(site, { pending: 90, total: 90 });

			expect(waits.reduce((sum, wait) => sum + wait, 0)).toBeGreaterThanOrEqual(300_000);
		});

		it("sets less aside when few migrations are pending", async () => {
			const cloudflare = provider({ requestBudget: { requests: 700, windowSeconds: 300 } });

			await cloudflare.beforeMigrate!(spec(), { pending: 2, total: 90 });
			await cloudflare.beforeMigrate!(spec(), { pending: 2, total: 90 });
			await cloudflare.beforeMigrate!(spec(), { pending: 2, total: 90 });

			expect(waits).toEqual([]);
		});

		it("waits as long as a response's Ratelimit header says when nothing is left", async () => {
			const cloudflare = provider();
			account.ratelimitHeader = '"default";r=0;t=30';
			// A lookup and the create: each answer says nothing is left.
			await cloudflare.ensureMediaStorage(spec());
			expect(waits).toEqual([30_000]);
			account.ratelimitHeader = '"default";r=40;t=30';

			await cloudflare.ensureMediaStorage(spec("corner"));

			expect(waits).toEqual([30_000, 30_000]);
		});

		it("gives a database query its full time after a wait for the budget", async () => {
			vi.useFakeTimers();
			try {
				const cloudflare = createCloudflareProvider(
					{ accountId: account.accountId, requestBudget: { requests: 2, windowSeconds: 60 } },
					{
						fetch: async (input, init) => {
							init?.signal?.throwIfAborted();
							return account.fetch(input, init);
						},
						now: () => Date.now(),
						sleep: (milliseconds) => new Promise((done) => setTimeout(done, milliseconds)),
						runWrangler: account.runWrangler,
					},
				).withContext({
					env: { CLOUDFLARE_API_TOKEN: account.token },
					fleetDir: root,
					processEnv: {},
					dryRun: false,
					log: () => {},
				});
				const settle = async <Result>(work: Promise<Result>): Promise<Result> => {
					const state = { pending: true };
					const settled = work.finally(() => {
						state.pending = false;
					});
					settled.catch(() => {});
					// oxlint-disable-next-line no-await-in-loop -- moves the clock until the work ends
					while (state.pending) await vi.advanceTimersByTimeAsync(10_000);
					return settled;
				};
				account.createDatabase("emdash-bakery");
				const db = await settle(cloudflare.connectDatabase(spec()));
				await settle(sql`select 1`.execute(db));

				const waited = await settle(sql<{ one: number }>`select 1 as one`.execute(db));

				expect(waited.rows).toEqual([{ one: 1 }]);
				await db.destroy();
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("a refused request", () => {
		it("stops with the retry time and isn't sent again", async () => {
			account.rateLimitNext((call) => call.path.endsWith("/r2/buckets"), 42);

			const refusal = await failureOf(provider().ensureMediaStorage(spec()));

			expect(refusal).toBeInstanceOf(FleetProviderError);
			expect(refusal).toMatchObject({ code: "RATE_LIMITED", retryAfterSeconds: 42 });
			expect(refusal.message).toContain("Run the command again in 42 seconds");
			expect(account.calls.filter((call) => call.path.endsWith("/r2/buckets"))).toHaveLength(1);
			expect(account.buckets.size).toBe(0);
		});

		it("waits out the retry time before it sends the next request", async () => {
			const cloudflare = provider();
			account.rateLimitNext((call) => call.path.endsWith("/r2/buckets"), 42);
			await failureOf(cloudflare.ensureMediaStorage(spec()));

			await cloudflare.ensureMediaStorage(spec());

			expect(waits).toEqual([42_000]);
			expect(account.buckets.size).toBe(1);
		});

		it("stops a database query with the rate limit, not as a failed write", async () => {
			const cloudflare = provider();
			const site = spec();
			await cloudflare.ensureDatabase(site);
			const db = await cloudflare.connectDatabase(site);
			await db.schema.createTable("probe").addColumn("id", "text").execute();
			account.rateLimitNext((call) => call.path.endsWith("/query"), 17);

			await expect(
				db
					.insertInto("probe" as never)
					.values({ id: "one" } as never)
					.execute(),
			).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfterSeconds: 17 });
			await db.destroy();
		});

		it("stops an upload with the rate limit", async () => {
			const cloudflare = provider();
			await cloudflare.ensureMediaStorage(spec());
			const storage = await cloudflare.connectMediaStorage(spec());
			account.rateLimitNext((call) => call.method === "PUT", 9);

			await expect(
				storage.upload({ key: "a.txt", body: new Uint8Array([1]), contentType: "text/plain" }),
			).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfterSeconds: 9 });
		});

		it("keeps the token out of the error when Cloudflare's answer repeats it", async () => {
			account.failNext(
				(call) => call.path.endsWith("/d1/database") && call.method === "POST",
				() =>
					Response.json(
						{
							success: false,
							errors: [{ code: 10000, message: `Authentication error for ${account.token}` }],
						},
						{ status: 403 },
					),
			);

			const error = await failureOf(provider().ensureDatabase(spec()));

			expect(error.message).toContain("POST /accounts/");
			expect(error.message).toContain("HTTP 403: 10000 Authentication error for [redacted]");
			expect(error.message).not.toContain(account.token);
		});

		it("says the token is missing without sending a request", async () => {
			const cloudflare = provider({}, { env: {} });

			await expect(cloudflare.ensureDatabase(spec())).rejects.toMatchObject({
				code: "CREDENTIAL_MISSING",
			});
			expect(account.calls).toEqual([]);
		});
	});

	describe("the deployment config", () => {
		async function config(site: SiteSpec, cloudflare = provider()): Promise<Record<string, any>> {
			await createStorage(cloudflare, site);
			const { path } = await cloudflare.writeDeployConfig(site, build());
			expect(path).toBe(join(root, ".emdash", "fleet", site.key, "wrangler.json"));
			return JSON.parse(readFileSync(path, "utf8"));
		}

		it("names the site's Worker and resources, and gives the site no public URL", async () => {
			const written = await config(spec());

			expect(written).toMatchObject({
				name: "emdash-bakery",
				account_id: account.accountId,
				main: join(root, "site", "dist", "server", "entry.mjs"),
				assets: { directory: join(root, "site", "dist", "client"), binding: "ASSETS" },
				compatibility_flags: ["nodejs_compat"],
				vars: { PUBLIC_REGION: "eu" },
				d1_databases: [
					{
						binding: "DB",
						database_name: "emdash-bakery",
						database_id: [...account.databases.keys()][0],
					},
				],
				r2_buckets: [{ binding: "MEDIA", bucket_name: "emdash-bakery-media" }],
				kv_namespaces: [{ binding: "SESSION", id: [...account.namespaces.keys()][0] }],
				version_metadata: { binding: "CF_VERSION_METADATA" },
				triggers: { crons: ["* * * * *"] },
				workers_dev: false,
				preview_urls: false,
			});
			expect(written).not.toHaveProperty("routes");
			expect(written).not.toHaveProperty("route");
		});

		it("keeps the project's own cron expressions", async () => {
			await writeBuildConfig({ triggers: { crons: ["*/5 * * * *", "0 3 * * *"] } });

			expect((await config(spec())).triggers).toEqual({ crons: ["*/5 * * * *", "0 3 * * *"] });
		});

		it("carries the custom domain once it is attached, so a deploy keeps it", async () => {
			const cloudflare = provider();
			const site = spec();
			await deployed(cloudflare, site);
			await cloudflare.attachDomain(site);

			const { path } = await cloudflare.writeDeployConfig(site, build());

			expect(JSON.parse(readFileSync(path, "utf8")).routes).toEqual([
				{ pattern: "bakery.example.com", custom_domain: true },
			]);
		});

		it("gives another KV namespace a per-site copy, and keeps a shared one's ID", async () => {
			await writeBuildConfig({
				kv_namespaces: [
					{ binding: "SESSION" },
					{ binding: "PAGE_CACHE", id: SESSION_NAMESPACE },
					{ binding: "FLAGS", id: "flags-namespace-id" },
				],
			});
			const site = spec("bakery", { bakery: { sharedBindings: ["FLAGS"] } });

			const written = await config(site);

			expect([...account.namespaces.values()].toSorted()).toEqual([
				"emdash-bakery-page-cache",
				"emdash-bakery-session",
			]);
			const byBinding = Object.fromEntries(
				(written.kv_namespaces as { binding: string; id: string }[]).map((entry) => [
					entry.binding,
					entry.id,
				]),
			);
			expect(byBinding.FLAGS).toBe("flags-namespace-id");
			expect(account.namespaces.get(byBinding.PAGE_CACHE!)).toBe("emdash-bakery-page-cache");
			expect(byBinding.PAGE_CACHE).not.toBe(SESSION_NAMESPACE);
		});

		it.each([
			["a Vectorize index", { vectorize: [{ binding: "VECTORIZE", index_name: "content" }] }],
			["a queue", { queues: { producers: [{ binding: "VECTORIZE", queue: "jobs" }] } }],
		])("stops at %s, which every site would share, until the entry shares it", async (_, extra) => {
			await writeBuildConfig(extra);
			const cloudflare = provider();
			await cloudflare.ensureDatabase(spec());
			await cloudflare.ensureMediaStorage(spec());
			await cloudflare.ensureSessionStore(spec());

			for (const refused of [
				() => cloudflare.ensureOtherStorage(spec(), build()),
				() => cloudflare.writeDeployConfig(spec(), build()),
			]) {
				// oxlint-disable-next-line no-await-in-loop -- two assertions
				await expect(refused()).rejects.toMatchObject({
					code: "BUILD_INVALID",
					message: expect.stringMatching(/binds VECTORIZE .* add VECTORIZE to sharedBindings/),
				});
			}

			const written = await config(spec("bakery", { bakery: { sharedBindings: ["VECTORIZE"] } }));
			expect(written).toMatchObject(extra);
		});

		it("refuses a shared binding without an ID, which Wrangler would fill with a new resource", async () => {
			await writeBuildConfig({ kv_namespaces: [{ binding: "SESSION" }, { binding: "FLAGS" }] });
			const site = spec("bakery", { bakery: { sharedBindings: ["FLAGS"] } });
			const cloudflare = provider();
			await createStorage(cloudflare, site);

			await expect(cloudflare.writeDeployConfig(site, build())).rejects.toMatchObject({
				code: "BUILD_INVALID",
				message: expect.stringContaining("FLAGS"),
			});
		});

		it("refuses to write a config before the site's resources exist", async () => {
			await expect(provider().writeDeployConfig(spec(), build())).rejects.toThrow(
				"emdash-bakery, the site's resource for the binding DB, doesn't exist yet",
			);
		});

		it("uses the binding names the provider is configured with", async () => {
			await writeBuildConfig({
				d1_databases: [{ binding: "CONTENT", database_name: "shared-project" }],
				r2_buckets: [{ binding: "UPLOADS", bucket_name: "shared-project-media" }],
				kv_namespaces: [{ binding: "SESSIONS" }],
			});
			const cloudflare = provider({
				bindings: { database: "CONTENT", media: "UPLOADS", session: "SESSIONS" },
			});

			const written = await config(spec(), cloudflare);

			expect(written.d1_databases[0]).toMatchObject({
				binding: "CONTENT",
				database_name: "emdash-bakery",
			});
			expect(written.r2_buckets[0]).toEqual({
				binding: "UPLOADS",
				bucket_name: "emdash-bakery-media",
			});
			expect(account.namespaces.size).toBe(1);
		});

		it("names the binding option when the build binds no database under the expected name", async () => {
			await writeBuildConfig({ d1_databases: [{ binding: "CONTENT", database_name: "x" }] });
			const cloudflare = provider();
			const site = spec();
			await cloudflare.ensureMediaStorage(site);
			await cloudflare.ensureSessionStore(site);
			await cloudflare.ensureOtherStorage(site, build());

			await expect(cloudflare.writeDeployConfig(site, build())).rejects.toMatchObject({
				code: "BUILD_INVALID",
			});
		});
	});

	describe("the config in a site's repository", () => {
		const STARTER = `{
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": "my-emdash-site",
	"main": "./src/worker.ts",
	"compatibility_date": "2026-02-24",
	"d1_databases": [
		{
			"binding": "DB",
			"database_name": "my-emdash-site",
		},
	],
	"r2_buckets": [
		{
			"binding": "MEDIA",
			"bucket_name": "my-emdash-media",
		},
	],
	// Co-editing rooms, one Durable Object per entry being edited
	"durable_objects": {
		"bindings": [{ "name": "EMDASH_ROOMS", "class_name": "EmDashRoom" }],
	},
	// General maintenance cron trigger
	"triggers": {
		"crons": ["*/5 * * * *"],
	},
}
`;
		const checkout = () => join(root, "checkout");
		const read = (file = "wrangler.jsonc") => readFileSync(join(checkout(), file), "utf8");
		const parsed = (file?: string): Record<string, any> => parseJsonc(read(file));

		async function repository(
			text = STARTER,
			file = "wrangler.jsonc",
			site = spec(),
			cloudflare = provider(),
		) {
			await mkdir(checkout(), { recursive: true });
			await writeFile(join(checkout(), file), text);
			await cloudflare.ensureDatabase(site);
			await cloudflare.ensureMediaStorage(site);
			await cloudflare.ensureSessionStore(site);
			return { site, cloudflare };
		}

		it("writes the site's Worker name and resources into the project's own file", async () => {
			const { site, cloudflare } = await repository();

			const written = await cloudflare.writeRepositoryConfig!(site, checkout());

			expect(written).toEqual({ files: ["wrangler.jsonc"], otherStorage: [] });
			expect(parsed()).toMatchObject({
				name: "emdash-bakery",
				main: "./src/worker.ts",
				d1_databases: [
					{
						binding: "DB",
						database_name: "emdash-bakery",
						database_id: [...account.databases.keys()][0],
					},
				],
				r2_buckets: [{ binding: "MEDIA", bucket_name: "emdash-bakery-media" }],
				kv_namespaces: [{ binding: "SESSION", id: [...account.namespaces.keys()][0] }],
				durable_objects: { bindings: [{ name: "EMDASH_ROOMS", class_name: "EmDashRoom" }] },
				version_metadata: { binding: "CF_VERSION_METADATA" },
				triggers: { crons: ["*/5 * * * *"] },
				workers_dev: false,
				preview_urls: false,
			});
			expect(parsed()).not.toHaveProperty("routes");
		});

		it("keeps the file's comments and its indentation", async () => {
			const { site, cloudflare } = await repository();

			await cloudflare.writeRepositoryConfig!(site, checkout());

			expect(read()).toContain("// Co-editing rooms, one Durable Object per entry being edited");
			expect(read()).toContain("// General maintenance cron trigger");
			expect(read()).toContain('\n\t"name": "emdash-bakery",\n');
		});

		it("changes nothing when it is called on its own result", async () => {
			const { site, cloudflare } = await repository();
			await cloudflare.writeRepositoryConfig!(site, checkout());
			const first = read();
			const sent = account.changes().length;

			const again = await cloudflare.writeRepositoryConfig!(site, checkout());

			expect(again.files).toEqual([]);
			expect(read()).toBe(first);
			expect(account.changes()).toHaveLength(sent);
		});

		it("adds the custom domain once it is attached, and nothing else", async () => {
			const { site, cloudflare } = await repository();
			await cloudflare.writeRepositoryConfig!(site, checkout());
			const before = read();
			await writeBuildConfig({});
			const config = await cloudflare.writeDeployConfig(site, build());
			await cloudflare.deploy(site, config.path);
			await cloudflare.attachDomain(site);

			const written = await cloudflare.writeRepositoryConfig!(site, checkout());

			expect(written.files).toEqual(["wrangler.jsonc"]);
			expect(parsed().routes).toEqual([{ pattern: "bakery.example.com", custom_domain: true }]);
			const { routes: _routes, ...rest } = parsed();
			expect(rest).toEqual(parseJsonc(before));
		});

		it("takes the template's own public URL and account out of the config", async () => {
			const { site, cloudflare } = await repository(
				JSON.stringify({
					name: "template",
					account_id: "0000000000000000000000000000beef",
					route: "template.example.com/*",
					routes: [{ pattern: "www.template.example.com", custom_domain: true }],
					workers_dev: true,
					d1_databases: [{ binding: "DB" }],
				}),
				"wrangler.json",
			);

			await cloudflare.writeRepositoryConfig!(site, checkout());

			const written = parsed("wrangler.json");
			expect(written).not.toHaveProperty("route");
			expect(written).not.toHaveProperty("routes");
			expect(written).not.toHaveProperty("account_id");
			expect(written.workers_dev).toBe(false);
			expect(written.triggers).toEqual({ crons: ["* * * * *"] });
		});

		it("creates a per-site copy for another binding, and leaves a shared one as it is", async () => {
			const text = JSON.stringify(
				{
					name: "template",
					d1_databases: [{ binding: "DB" }],
					kv_namespaces: [
						{ binding: "CACHE", id: "template-cache" },
						{ binding: "FLAGS", id: SESSION_NAMESPACE },
					],
				},
				null,
				2,
			);
			const { site, cloudflare } = await repository(
				text,
				"wrangler.json",
				spec("bakery", { bakery: { sharedBindings: ["FLAGS"] } }),
			);

			const written = await cloudflare.writeRepositoryConfig!(site, checkout());

			expect(written.otherStorage).toMatchObject([
				{ kind: "otherStorage", binding: "CACHE", name: "emdash-bakery-cache", created: true },
			]);
			const namespaces = new Map(Array.from(account.namespaces, ([id, title]) => [title, id]));
			expect(parsed("wrangler.json").kv_namespaces).toEqual([
				{ binding: "CACHE", id: namespaces.get("emdash-bakery-cache") },
				{ binding: "FLAGS", id: SESSION_NAMESPACE },
				{ binding: "SESSION", id: namespaces.get("emdash-bakery-session") },
			]);
			expect(read("wrangler.json")).toContain('\n  "name": "emdash-bakery"');
		});

		it("refuses a shared binding without an ID, which Wrangler would fill with a new resource, before it creates anything", async () => {
			const { site, cloudflare } = await repository(
				JSON.stringify({
					d1_databases: [{ binding: "DB" }],
					kv_namespaces: [{ binding: "CACHE" }, { binding: "FLAGS" }],
				}),
				"wrangler.json",
				spec("bakery", { bakery: { sharedBindings: ["FLAGS"] } }),
			);
			const created = account.changes().length;

			const error = await failureOf(cloudflare.writeRepositoryConfig!(site, checkout()));

			expect(error).toBeInstanceOf(FleetProviderError);
			expect(error.message).toContain("The binding FLAGS has no resource ID");
			expect(account.changes()).toHaveLength(created);
		});

		it.each([
			["wrangler.toml", 'name = "template"\n', "The project's Wrangler config is wrangler.toml"],
			["cloudflare.config.ts", "export default {};\n", "is cloudflare.config.ts"],
			["astro.config.mjs", "export default {};\n", "has no wrangler.jsonc or wrangler.json"],
			["wrangler.jsonc", '{ "name": ', "isn't a Wrangler config the tool can read"],
			["wrangler.jsonc", '{ "name": "template" }', "binds no D1 database as DB"],
			[
				"wrangler.jsonc",
				'{ "d1_databases": [{ "binding": "DB" }], "kv_namespaces": [{ "binding": "CACHE" }], "env": { "production": { "workers_dev": true } } }',
				"has `env` sections",
			],
		])(
			"stops at a project whose config is %s: %s, before it creates anything",
			async (file, text, message) => {
				const { site, cloudflare } = await repository(text, file);
				const created = account.changes().length;

				const error = await failureOf(cloudflare.writeRepositoryConfig!(site, checkout()));

				expect(error.code).toBe("BUILD_INVALID");
				expect(error.message).toContain(message);
				expect(read(file)).toBe(text);
				expect(account.changes()).toHaveLength(created);
			},
		);

		it.each(["cloudflare.config.ts", "wrangler.toml"])(
			"stops at a project that has a wrangler.jsonc and a %s, and writes into neither",
			async (other) => {
				const { site, cloudflare } = await repository();
				await writeFile(join(checkout(), other), "");

				const error = await failureOf(cloudflare.writeRepositoryConfig!(site, checkout()));

				expect(error.code).toBe("BUILD_INVALID");
				expect(error.message).toContain(`has both wrangler.jsonc and ${other}`);
				expect(read()).toBe(STARTER);
			},
		);

		it("stops at a binding every site would share, and writes nothing, until the entry shares it", async () => {
			const text = JSON.stringify({
				d1_databases: [{ binding: "DB" }],
				vectorize: [{ binding: "VECTORIZE", index_name: "content" }],
			});
			const { site, cloudflare } = await repository(text, "wrangler.json");
			const created = account.changes().length;

			const error = await failureOf(cloudflare.writeRepositoryConfig!(site, checkout()));

			expect(error.code).toBe("BUILD_INVALID");
			expect(error.message).toMatch(/binds VECTORIZE .* add VECTORIZE to sharedBindings/);
			expect(read("wrangler.json")).toBe(text);
			expect(account.changes()).toHaveLength(created);

			const shared = spec("bakery", { bakery: { sharedBindings: ["VECTORIZE"] } });
			await cloudflare.writeRepositoryConfig!(shared, checkout());
			expect(parsed("wrangler.json").vectorize).toEqual([
				{ binding: "VECTORIZE", index_name: "content" },
			]);
		});

		it("refuses to write a config before the site's resources exist", async () => {
			await mkdir(checkout(), { recursive: true });
			await writeFile(join(checkout(), "wrangler.jsonc"), STARTER);

			const error = await failureOf(provider().writeRepositoryConfig!(spec(), checkout()));

			expect(error.message).toContain("emdash-bakery");
			expect(error.message).toContain("doesn't exist yet");
			expect(read()).toBe(STARTER);
		});

		it("reports the file it would write in a dry run, and writes nothing", async () => {
			const { site } = await repository();
			const lines: string[] = [];
			const sent = account.changes().length;

			const written = await provider({}, { dryRun: true, log: (line) => lines.push(line) })
				.writeRepositoryConfig!(site, checkout());

			expect(written.files).toEqual(["wrangler.jsonc"]);
			expect(read()).toBe(STARTER);
			expect(lines.join("\n")).toContain('"name": "emdash-bakery"');
			expect(account.changes()).toHaveLength(sent);
		});

		it("names the site's own Worker, domain and account in what the pipeline needs", () => {
			const lines = provider().pipelineSetup!(spec()).join("\n");

			expect(lines).toContain("Workers: Editor for emdash-bakery");
			expect(lines).toContain("while bakery.example.com is attached");
			expect(lines).toContain(`CLOUDFLARE_ACCOUNT_ID (${account.accountId})`);
		});
	});

	describe("a deploy", () => {
		it("runs the project's Wrangler with the token, and without any site's token or key", async () => {
			const cloudflare = provider({}, { processEnv: { PATH: "/usr/bin", HOME: "/home/operator" } });
			const { config, deploymentId } = await deployed(cloudflare, spec());

			expect(account.wranglerRuns).toEqual([
				{
					args: ["deploy", "--config", config.path],
					cwd: join(root, "site"),
					env: {
						PATH: "/usr/bin",
						HOME: "/home/operator",
						CLOUDFLARE_API_TOKEN: account.token,
						CLOUDFLARE_ACCOUNT_ID: account.accountId,
					},
				},
			]);
			expect(deploymentId).toBe(account.workers.get("emdash-bakery")?.versions.at(-1));
		});

		it("hands secrets over in a file only its owner can read, and deletes it", async () => {
			const cloudflare = provider();
			const site = spec();
			await createStorage(cloudflare, site);
			const config = await cloudflare.writeDeployConfig(site, build());

			await cloudflare.deploy(site, config.path, { EMDASH_ENCRYPTION_KEY: "key-value-1" });

			const [run] = account.wranglerRuns;
			expect(run?.secrets).toEqual({ EMDASH_ENCRYPTION_KEY: "key-value-1" });
			expect(run?.secretsFileMode).toBe(0o600);
			expect(run?.args.slice(0, 4)).toEqual(["deploy", "--config", config.path, "--secrets-file"]);
			expect(dirname(run!.args[4]!)).toBe(dirname(config.path));
			expect(readdirSync(dirname(config.path))).toEqual(["wrangler.json"]);
		});

		it("deletes the secrets file when the deploy fails, and keeps the token out of the error", async () => {
			let secretsFile: string | undefined;
			const cloudflare = provider({}, {}, async (run) => {
				secretsFile = run.args[run.args.indexOf("--secrets-file") + 1];
				throw new Error(
					`Uploading emdash-bakery\n✘ [ERROR] Authentication error [code: 10000] for ${run.env.CLOUDFLARE_API_TOKEN}`,
				);
			});
			const site = spec();
			await createStorage(cloudflare, site);
			const config = await cloudflare.writeDeployConfig(site, build());

			const error = await failureOf(
				cloudflare.deploy(site, config.path, { EMDASH_ENCRYPTION_KEY: "key-value-1" }),
			);

			expect(error).toMatchObject({ code: "PLATFORM_ERROR" });
			expect(error.message).toContain("wrangler deploy failed for emdash-bakery");
			expect(error.message).toContain("Authentication error [code: 10000] for [redacted]");
			expect(error.message).not.toContain(account.token);
			expect(secretsFile).toBeDefined();
			expect(existsSync(secretsFile!)).toBe(false);
			expect(readdirSync(dirname(config.path))).toEqual(["wrangler.json"]);
		});

		it("names the Cron Trigger limit when the deploy is refused for it", async () => {
			const cloudflare = provider();
			const site = spec();
			await createStorage(cloudflare, site);
			const config = await cloudflare.writeDeployConfig(site, build());
			account.cronTriggerLimit = 0;

			await expect(cloudflare.deploy(site, config.path)).rejects.toMatchObject({
				code: "SCHEDULE_LIMIT",
				message: expect.stringContaining("Cron Trigger of emdash-bakery"),
			});
		});

		it("names the Cron Trigger limit when the API refuses the schedule", async () => {
			const cloudflare = provider();
			const site = spec();
			await deployed(cloudflare, site);
			await cloudflare.removeSchedule(site);
			account.cronTriggerLimit = 0;

			await expect(cloudflare.ensureSchedule(site)).rejects.toMatchObject({
				code: "SCHEDULE_LIMIT",
			});
		});

		it("reports another schedule failure as it is, for a Worker whose name reads like a limit", async () => {
			const cloudflare = provider();
			const site = spec("maximum-limit");
			await deployed(cloudflare, site);
			await cloudflare.removeSchedule(site);
			account.failNext(
				(call) => call.method === "PUT" && call.path.endsWith("/schedules"),
				() =>
					Response.json(
						{ success: false, errors: [{ code: 10001, message: "Internal error" }], result: null },
						{ status: 500 },
					),
			);

			await expect(cloudflare.ensureSchedule(site)).rejects.toMatchObject({
				code: "PLATFORM_ERROR",
			});
		});

		it("passes on why Wrangler couldn't start, not as a failed deploy", async () => {
			const cloudflare = provider({}, {}, () => {
				throw new FleetProviderError("BUILD_INVALID", "The project has no Wrangler installed.");
			});
			const site = spec();
			await createStorage(cloudflare, site);
			const config = await cloudflare.writeDeployConfig(site, build());

			await expect(cloudflare.deploy(site, config.path)).rejects.toMatchObject({
				code: "BUILD_INVALID",
				message: "The project has no Wrangler installed.",
			});
		});

		it("reports another limit as a failed deploy, for a Worker whose name reads like a schedule", async () => {
			const cloudflare = provider({}, {}, async (run) => {
				throw new Error(
					`Uploading emdash-schedule-shop\n✘ [ERROR] A request to the Cloudflare API (/accounts/${run.env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/emdash-schedule-shop/schedules) failed.\n\n  Your Worker exceeded the size limit of 10 MiB. [code: 10027]`,
				);
			});
			const site = spec("schedule-shop");
			await createStorage(cloudflare, site);
			const config = await cloudflare.writeDeployConfig(site, build());

			await expect(cloudflare.deploy(site, config.path)).rejects.toMatchObject({
				code: "PLATFORM_ERROR",
				message: expect.stringContaining("exceeded the size limit"),
			});
		});

		it("keeps the end of a long Wrangler output, where the reason is", async () => {
			const cloudflare = provider({}, {}, async (run) => {
				throw new Error(
					[
						...Array.from({ length: 20 }, (_, line) => `${line} ${"uploaded asset ".repeat(8)}`),
						`✘ [ERROR] Authentication error [code: 10000] for ${run.env.CLOUDFLARE_API_TOKEN}`,
					].join("\n"),
				);
			});
			const site = spec();
			await createStorage(cloudflare, site);
			const config = await cloudflare.writeDeployConfig(site, build());

			const error = await failureOf(cloudflare.deploy(site, config.path));

			expect(error.message).toMatch(/^wrangler deploy failed for emdash-bakery:\n/);
			expect(error.message).toMatch(/Authentication error \[code: 10000\] for \[redacted\]$/);
			expect(error.message.length).toBeLessThanOrEqual(500);
		});

		it("deletes a secrets file that a killed run left behind", async () => {
			const cloudflare = provider();
			const site = spec();
			await createStorage(cloudflare, site);
			const config = await cloudflare.writeDeployConfig(site, build());
			writeFileSync(join(dirname(config.path), ".secrets-left-behind.json"), "{}");

			await cloudflare.deploy(site, config.path);

			expect(readdirSync(dirname(config.path))).toEqual(["wrangler.json"]);
		});

		it("finds a site's other storage in the project's build when the generated config is gone", async () => {
			await writeBuildConfig({ kv_namespaces: [{ binding: "SESSION" }, { binding: "CACHE" }] });
			const site = spec();
			await deployed(provider(), site);
			await rm(join(root, ".emdash"), { recursive: true });

			await provider().deleteResources(site, [
				"domain",
				"schedule",
				"deployment",
				"otherStorage",
				"sessionStore",
				"mediaStorage",
				"database",
			]);

			expect([...account.namespaces.values()]).toEqual([]);
		});

		it("reports the rest of a site without its other storage when neither config nor build is there", async () => {
			const site = spec();
			await createStorage(provider(), site);
			await rm(join(root, "site", "dist"), { recursive: true });

			const report = await provider().inspect(site);

			expect(report.otherStorage).toBeUndefined();
			expect(report.found.database?.name).toBe(site.names.database);
		});
	});

	describe("the project's Wrangler", () => {
		async function installWrangler(script: string): Promise<void> {
			const dir = join(root, "site", "node_modules", "wrangler");
			await mkdir(join(dir, "bin"), { recursive: true });
			await writeFile(join(dir, "package.json"), JSON.stringify({ name: "wrangler" }));
			await writeFile(join(dir, "bin", "wrangler.js"), script);
		}

		it("runs the Wrangler installed in the project, with the run's environment", async () => {
			await installWrangler(
				"console.log(JSON.stringify({ args: process.argv.slice(2), token: process.env.CLOUDFLARE_API_TOKEN }));",
			);

			const printed = await defaultDependencies.runWrangler({
				args: ["deploy", "--config", "site.json"],
				cwd: join(root, "site"),
				env: { CLOUDFLARE_API_TOKEN: account.token },
			});

			expect(JSON.parse(printed)).toEqual({
				args: ["deploy", "--config", "site.json"],
				token: account.token,
			});
		});

		it("fails with what Wrangler printed when it exits with an error", async () => {
			await installWrangler(
				'console.error("✘ [ERROR] Worker exceeded the size limit"); process.exit(1);',
			);

			await expect(
				defaultDependencies.runWrangler({ args: ["deploy"], cwd: join(root, "site"), env: {} }),
			).rejects.toThrow("Worker exceeded the size limit");
		});
	});

	describe("a dry run", () => {
		it("sends only reads, and reports every request and the config it would write", async () => {
			const lines: string[] = [];
			const cloudflare = provider(
				{ d1Location: "weur" },
				{ dryRun: true, log: (line) => lines.push(line) },
			);
			const site = spec();

			await createStorage(cloudflare, site);
			const config = await cloudflare.writeDeployConfig(site, build());
			await cloudflare.deploy(site, config.path, { EMDASH_ENCRYPTION_KEY: "key-value-1" });
			await cloudflare.ensureSchedule(site);
			await cloudflare.attachDomain(site);

			expect(changes()).toEqual([]);
			expect(account.wranglerRuns).toEqual([]);
			expect(existsSync(join(root, ".emdash"))).toBe(false);
			const report = lines.join("\n");
			expect(report).toContain(
				`POST ${accountPath()}/d1/database {"name":"emdash-bakery","primary_location_hint":"weur"}`,
			);
			expect(report).toContain(`POST ${accountPath()}/r2/buckets`);
			expect(report).toContain(`POST ${accountPath()}/storage/kv/namespaces`);
			expect(report).toContain(`write ${config.path}`);
			expect(report).toContain('"database_id": "<DB id>"');
			expect(report).toMatch(
				/wrangler deploy --config \S+ --secrets-file \S+ {2}\(secrets: EMDASH_ENCRYPTION_KEY\)/,
			);
			expect(report).toContain(`PUT ${accountPath()}/workers/scripts/emdash-bakery/schedules`);
			expect(report).toContain(`PUT ${accountPath()}/workers/domains`);
			expect(report).not.toContain("key-value-1");
			expect(report).not.toContain(account.token);
		});

		it("deletes nothing: the bucket keeps its objects and the site its generated config", async () => {
			const site = spec();
			const real = provider();
			const { config } = await deployed(real, site);
			const media = await real.connectMediaStorage(site);
			await media.upload({ key: "logo.png", body: new Uint8Array([1]), contentType: "image/png" });
			const before = changes().length;
			const lines: string[] = [];

			await provider({}, { dryRun: true, log: (line) => lines.push(line) }).deleteResources(site, [
				"domain",
				"schedule",
				"deployment",
				"otherStorage",
				"sessionStore",
				"mediaStorage",
				"database",
			]);

			expect(changes()).toHaveLength(before);
			expect(account.buckets.get("emdash-bakery-media")?.size).toBe(1);
			expect(existsSync(config.path)).toBe(true);
			const report = lines.join("\n");
			expect(report).toContain("delete every object in the R2 bucket emdash-bakery-media");
			expect(report).toContain(`DELETE ${accountPath()}/r2/buckets/emdash-bakery-media`);
			expect(report).toContain(`DELETE ${accountPath()}/workers/scripts/emdash-bakery`);
		});
	});
});
