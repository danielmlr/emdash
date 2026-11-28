import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { Plugin } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PluginDescriptor } from "../../../../src/astro/integration/runtime.js";
import {
	generateConfigModule,
	generateDialectModule,
	generateEnvModule,
	generateRoomsModule,
	generateSchedulerModule,
	generateSeedModule,
	RESOLVED_VIRTUAL_BUILD_ID,
	RESOLVED_VIRTUAL_SANDBOXED_PLUGINS_ID,
	RESOLVED_VIRTUAL_SCHEDULER_ID,
} from "../../../../src/astro/integration/virtual-modules.js";
import {
	createVirtualModulesPlugin,
	type VitePluginOptions,
} from "../../../../src/astro/integration/vite-config.js";
import { defaultSeed } from "../../../../src/seed/default.js";
import { resolveSeed } from "../../../../src/seed/resolve.js";

describe("generateConfigModule", () => {
	it("round-trips the serialisable config shape via default export", () => {
		const source = generateConfigModule({
			siteUrl: "https://example.com",
			trustedProxyHeaders: ["x-real-ip", "fly-client-ip"],
			maxUploadSize: 52_428_800,
		});
		// The virtual module is `export default <JSON>` — eval by stripping
		// the prefix and parsing.
		const prefix = "export default ";
		expect(source.startsWith(prefix)).toBe(true);
		const json = source.slice(prefix.length).replace(/;$/, "");
		const parsed = JSON.parse(json);
		expect(parsed.trustedProxyHeaders).toEqual(["x-real-ip", "fly-client-ip"]);
		expect(parsed.siteUrl).toBe("https://example.com");
	});
});

describe("generateDialectModule", () => {
	it("emits undefined createDialect and null stub when no entrypoint is configured", () => {
		const out = generateDialectModule({
			supportsRequestScope: false,
			supportsCoalescing: false,
			supportsCollectionDeletionGuard: false,
		});
		expect(out).toContain("export const createDialect = undefined");
		expect(out).toContain("export const createRequestScopedDb = (_opts) => null");
	});

	it("emits a null stub for adapters that don't support request scoping", () => {
		const out = generateDialectModule({
			entrypoint: "some-adapter/dialect",
			type: "sqlite",
			supportsRequestScope: false,
			supportsCoalescing: false,
			supportsCollectionDeletionGuard: false,
		});
		expect(out).toContain(`import { createDialect as _createDialect } from "some-adapter/dialect"`);
		expect(out).toContain("export const createRequestScopedDb = (_opts) => null");
		expect(out).toContain("export const createCoalescingDialect = undefined");
		expect(out).not.toContain("_dialectModule.createCoalescingDialect");
		expect(out).not.toContain(`export { createRequestScopedDb } from`);
	});

	it("re-exports createRequestScopedDb from the adapter when supportsRequestScope is true", () => {
		const out = generateDialectModule({
			entrypoint: "@emdash-cms/cloudflare/db/d1",
			type: "sqlite",
			supportsRequestScope: true,
			supportsCoalescing: true,
			supportsCollectionDeletionGuard: true,
		});
		expect(out).toContain(`export { createRequestScopedDb } from "@emdash-cms/cloudflare/db/d1"`);
		expect(out).toContain(
			`import { createCoalescingDialect as _createCoalescingDialect } from "@emdash-cms/cloudflare/db/d1"`,
		);
		expect(out).toContain("export const createCoalescingDialect = _createCoalescingDialect");
		expect(out).toContain(
			`export { executeCollectionDeletionGuard } from "@emdash-cms/cloudflare/db/d1"`,
		);
		expect(out).not.toContain("= () => null");
		expect(out).not.toContain("= (_opts) => null");
	});

	it("threads the dialect type through", () => {
		const out = generateDialectModule({
			entrypoint: "emdash/db/postgres",
			type: "postgres",
			supportsRequestScope: false,
			supportsCoalescing: false,
			supportsCollectionDeletionGuard: false,
		});
		expect(out).toContain(`export const dialectType = "postgres"`);
	});
});

describe("generateRoomsModule", () => {
	it("loads the in-process room host on @astrojs/node with co-editing on", () => {
		expect(generateRoomsModule("@astrojs/node", true, false)).toContain(
			'export { createRoomHost } from "emdash/internal/co-editing/node"',
		);
	});

	it("loads the Durable Object room host on @astrojs/cloudflare with co-editing on", () => {
		expect(generateRoomsModule("@astrojs/cloudflare", true, true)).toContain(
			'export { createRoomHost } from "@emdash-cms/cloudflare/internal/rooms"',
		);
	});

	it("gives a Cloudflare site that can't resolve @emdash-cms/cloudflare/internal/rooms no room host", () => {
		const out = generateRoomsModule("@astrojs/cloudflare", true, false);
		expect(out).toContain("export const createRoomHost = null");
		expect(out).not.toContain("@emdash-cms/cloudflare");
	});

	it.each([
		["@astrojs/node", false, false],
		["@astrojs/cloudflare", false, true],
		["@astrojs/netlify", true, true],
		[undefined, true, true],
	])(
		"gives %s with co-editing %s and Cloudflare rooms resolvable %s no room host",
		(adapter, coEditing, cloudflareRoomsResolves) => {
			const out = generateRoomsModule(adapter, coEditing, cloudflareRoomsResolves);
			expect(out).toContain("export const createRoomHost = null");
			expect(out).not.toContain("co-editing/node");
			expect(out).not.toContain("@emdash-cms/cloudflare");
		},
	);
});

describe("generateSchedulerModule", () => {
	it("disables the timer for a Cloudflare production build (Cron Trigger drives it)", () => {
		const out = generateSchedulerModule("@astrojs/cloudflare");
		expect(out).toContain("export const createScheduler = null");
		expect(out).not.toContain("NodeCronScheduler");
	});

	it("does not emit a detached timer inside Cloudflare local dev", () => {
		const out = generateSchedulerModule("@astrojs/cloudflare");
		expect(out).toContain("export const createScheduler = null");
		expect(out).not.toContain("NodeCronScheduler");
	});

	it("emits a NodeCronScheduler factory for non-Cloudflare adapters", () => {
		const out = generateSchedulerModule("@astrojs/node");
		expect(out).toContain('import { NodeCronScheduler } from "emdash"');
		expect(out).not.toContain("createScheduler = null");
	});

	it("emits a NodeCronScheduler factory when no adapter is configured", () => {
		const out = generateSchedulerModule(undefined);
		expect(out).toContain("export function createScheduler(executor)");
	});
});

describe("generateEnvModule", () => {
	it("re-exports cloudflare:workers' env under the Cloudflare adapter", () => {
		const out = generateEnvModule("@astrojs/cloudflare");
		expect(out).toBe('export { env } from "cloudflare:workers";');
	});

	it("exports undefined for non-Cloudflare adapters (#1736)", () => {
		const out = generateEnvModule("@astrojs/node");
		expect(out).toBe("export const env = undefined;");
		expect(out).not.toContain("cloudflare:workers");
	});

	it("exports undefined when no adapter is configured", () => {
		const out = generateEnvModule(undefined);
		expect(out).toBe("export const env = undefined;");
	});
});

describe("createVirtualModulesPlugin scheduler wiring", () => {
	// Invoke a Vite plugin hook that may be a function or { handler } object.
	function callHook<T>(hook: unknown, ...args: unknown[]): T {
		const fn = typeof hook === "function" ? hook : (hook as { handler: unknown }).handler;
		return (fn as (...a: unknown[]) => T)(...args);
	}

	function callHookWithContext<T>(hook: unknown, context: unknown, ...args: unknown[]): T {
		const fn = typeof hook === "function" ? hook : (hook as { handler: unknown }).handler;
		return (fn as (...a: unknown[]) => T).call(context, ...args);
	}

	function buildPlugin(adapterName: string | undefined): Plugin {
		const options = {
			serializableConfig: {},
			resolvedConfig: {},
			pluginDescriptors: [],
			astroConfig: { adapter: adapterName ? { name: adapterName } : undefined },
		} as unknown as VitePluginOptions;
		return createVirtualModulesPlugin(options);
	}

	it("keeps the timer out of the Cloudflare worker during `astro dev`", () => {
		const plugin = buildPlugin("@astrojs/cloudflare");
		callHook(plugin.configResolved, { command: "build" });

		const out = callHook<string>(plugin.load, RESOLVED_VIRTUAL_SCHEDULER_ID);
		expect(out).toContain("export const createScheduler = null");
		expect(out).not.toContain("NodeCronScheduler");
	});

	it("disables the timer under the Cloudflare adapter for a production build", () => {
		const plugin = buildPlugin("@astrojs/cloudflare");
		callHook(plugin.configResolved, { command: "build" });

		const out = callHook<string>(plugin.load, RESOLVED_VIRTUAL_SCHEDULER_ID);
		expect(out).toContain("export const createScheduler = null");
		expect(out).not.toContain("NodeCronScheduler");
	});

	it("keeps the build timestamp stable across repeated loads", () => {
		const plugin = buildPlugin("@astrojs/cloudflare");
		callHook(plugin.configResolved, { command: "build" });

		const first = callHook<string>(plugin.load, RESOLVED_VIRTUAL_BUILD_ID);
		const second = callHook<string>(plugin.load, RESOLVED_VIRTUAL_BUILD_ID);

		expect(first).toBe(second);
		expect(Number(/buildTime = (\d+)/.exec(first)?.[1])).toBeGreaterThan(0);
	});

	it("watches resolved sandbox plugin entries", () => {
		const projectRoot = mkdtempSync(join(tmpdir(), "emdash-sandbox-watch-test-"));
		try {
			const pluginDir = join(projectRoot, "node_modules", "@test", "watch-plugin");
			const entryPath = join(pluginDir, "dist", "sandbox-entry.mjs");
			mkdirSync(join(pluginDir, "dist"), { recursive: true });
			writeFileSync(join(projectRoot, "package.json"), JSON.stringify({ name: "test-project" }));
			writeFileSync(entryPath, "export default { hooks: {} };");
			writeFileSync(
				join(pluginDir, "package.json"),
				JSON.stringify({
					name: "@test/watch-plugin",
					exports: { "./sandbox": "./dist/sandbox-entry.mjs" },
				}),
			);

			const descriptor: PluginDescriptor = {
				id: "watch-plugin",
				version: "1.0.0",
				entrypoint: "@test/watch-plugin/sandbox",
				format: "standard",
				capabilities: [],
				allowedHosts: [],
				storage: {},
				adminPages: [],
				adminWidgets: [],
			};
			const options = {
				serializableConfig: {},
				resolvedConfig: { sandboxed: [descriptor] },
				pluginDescriptors: [],
				astroConfig: { root: pathToFileURL(`${projectRoot}/`) },
			} as unknown as VitePluginOptions;
			const plugin = createVirtualModulesPlugin(options);
			const addWatchFile = vi.fn();

			const source = callHookWithContext<string>(
				plugin.load,
				{ addWatchFile },
				RESOLVED_VIRTUAL_SANDBOXED_PLUGINS_ID,
			);

			expect(source).toContain("export default { hooks: {} };");
			expect(addWatchFile).toHaveBeenCalledOnce();
			// Module resolution canonicalizes macOS' /var -> /private/var symlink.
			// Compare the physical path so this contract is portable across hosts.
			expect(addWatchFile).toHaveBeenCalledWith(realpathSync(entryPath));
		} finally {
			rmSync(projectRoot, { recursive: true, force: true });
		}
	});
});

describe("generateSeedModule", () => {
	let projectRoot: string;

	beforeEach(() => {
		projectRoot = mkdtempSync(join(tmpdir(), "emdash-seed-test-"));
	});

	afterEach(() => {
		rmSync(projectRoot, { recursive: true, force: true });
	});

	const sampleSeed = (name: string) => ({
		version: "1",
		meta: { name },
		collections: [],
	});

	/** The module's exports, as a build that embeds it would see them. */
	async function embedded(source: string): Promise<{
		seed: unknown;
		userSeed: unknown;
		mediaBasePath?: string;
	}> {
		const file = join(projectRoot, "embedded-seed.mjs");
		writeFileSync(file, source);
		return import(/* @vite-ignore */ pathToFileURL(file).href);
	}

	/** A direct lookup finds the seed the generated module embeds. */
	async function expectSameSeed(
		out: string,
		expected: { source: string; name: string; directory: string },
	) {
		const mediaBasePath = join(projectRoot, expected.directory);
		const resolved = resolveSeed(projectRoot);
		expect(resolved).toMatchObject({
			source: expected.source,
			seed: sampleSeed(expected.name),
			mediaBasePath,
		});
		expect(await embedded(out)).toMatchObject({
			seed: resolved.seed,
			userSeed: resolved.seed,
			mediaBasePath,
		});
	}

	it("prefers .emdash/seed.json over package.json#emdash.seed and seed/seed.json", async () => {
		mkdirSync(join(projectRoot, ".emdash"));
		writeFileSync(
			join(projectRoot, ".emdash", "seed.json"),
			JSON.stringify(sampleSeed("dot-emdash")),
		);

		writeFileSync(
			join(projectRoot, "package.json"),
			JSON.stringify({ name: "x", emdash: { seed: "custom-seed.json" } }),
		);
		writeFileSync(join(projectRoot, "custom-seed.json"), JSON.stringify(sampleSeed("pkg-pointer")));

		mkdirSync(join(projectRoot, "seed"));
		writeFileSync(
			join(projectRoot, "seed", "seed.json"),
			JSON.stringify(sampleSeed("conventional")),
		);

		const out = generateSeedModule(projectRoot);
		expect(out).toContain(`"name":"dot-emdash"`);
		expect(out).toContain("export const seed = userSeed;");
		expect(out).toContain(
			`export const mediaBasePath = ${JSON.stringify(join(projectRoot, ".emdash"))};`,
		);

		await expectSameSeed(out, {
			source: ".emdash/seed.json",
			name: "dot-emdash",
			directory: ".emdash",
		});
	});

	it("uses package.json#emdash.seed when .emdash/seed.json is absent", async () => {
		writeFileSync(
			join(projectRoot, "package.json"),
			JSON.stringify({ name: "x", emdash: { seed: "custom/site.json" } }),
		);
		mkdirSync(join(projectRoot, "custom"));
		writeFileSync(join(projectRoot, "custom", "site.json"), JSON.stringify(sampleSeed("via-pkg")));
		mkdirSync(join(projectRoot, "seed"));
		writeFileSync(
			join(projectRoot, "seed", "seed.json"),
			JSON.stringify(sampleSeed("conventional")),
		);

		const out = generateSeedModule(projectRoot);
		expect(out).toContain(`"name":"via-pkg"`);
		expect(out).toContain(
			`export const mediaBasePath = ${JSON.stringify(join(projectRoot, "custom"))};`,
		);

		await expectSameSeed(out, {
			source: "package.json",
			name: "via-pkg",
			directory: "custom",
		});
	});

	it("falls back to seed/seed.json when no pointer is configured", async () => {
		writeFileSync(join(projectRoot, "package.json"), JSON.stringify({ name: "x" }));
		mkdirSync(join(projectRoot, "seed"));
		writeFileSync(
			join(projectRoot, "seed", "seed.json"),
			JSON.stringify(sampleSeed("conventional-fallback")),
		);

		const out = generateSeedModule(projectRoot);
		expect(out).toContain(`"name":"conventional-fallback"`);
		expect(out).toContain("export const seed = userSeed;");
		expect(out).toContain(
			`export const mediaBasePath = ${JSON.stringify(join(projectRoot, "seed"))};`,
		);

		await expectSameSeed(out, {
			source: "seed/seed.json",
			name: "conventional-fallback",
			directory: "seed",
		});
	});

	it("falls through to the default seed when no user seed is found", async () => {
		writeFileSync(join(projectRoot, "package.json"), JSON.stringify({ name: "x" }));

		const out = generateSeedModule(projectRoot);
		expect(out).toContain("export const userSeed = null;");
		expect(out).toContain("export const seed = ");
		expect(out).toContain("export const mediaBasePath = undefined;");

		const resolved = resolveSeed(projectRoot);
		expect(resolved).toEqual({ source: "default", seed: defaultSeed });
		const module = await embedded(out);
		expect(module.seed).toEqual(resolved.seed);
		expect(module.userSeed).toBeNull();
		expect(module.mediaBasePath).toBeUndefined();
	});

	it.each([
		{
			skipped: "a .emdash/seed.json that isn't valid JSON",
			files: { ".emdash/seed.json": "{ not json" },
		},
		{
			skipped: "a package.json pointer to a file that doesn't exist",
			files: { "package.json": JSON.stringify({ name: "x", emdash: { seed: "missing.json" } }) },
		},
	])("passes over $skipped", async ({ files }) => {
		mkdirSync(join(projectRoot, ".emdash"));
		mkdirSync(join(projectRoot, "seed"));
		writeFileSync(join(projectRoot, "seed", "seed.json"), JSON.stringify(sampleSeed("next")));
		for (const [path, content] of Object.entries(files)) {
			writeFileSync(join(projectRoot, path), content);
		}

		expect(resolveSeed(projectRoot)).toMatchObject({
			source: "seed/seed.json",
			seed: sampleSeed("next"),
		});
		expect((await embedded(generateSeedModule(projectRoot))).seed).toEqual(sampleSeed("next"));
	});
});
