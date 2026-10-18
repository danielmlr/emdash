import type { PluginManifest } from "@emdash-cms/plugin-types";
import { PublishingClient } from "@emdash-cms/registry-client";
import type { Did } from "@emdash-cms/registry-client";
import { NSID } from "@emdash-cms/registry-lexicons";
import { describe, expect, it } from "vitest";

import { publishRelease } from "../src/publish/api.js";
import { unpublishNotes, unpublishPackage } from "../src/unpublish/api.js";
import { MockPds } from "./mock-pds.js";

const TEST_DID: Did = "did:plc:test123";
const SLUG = "test-plugin";
const PROFILE_URI = `at://${TEST_DID}/${NSID.packageProfile}/${SLUG}`;

function buildPublisher(pds: MockPds): PublishingClient {
	return PublishingClient.fromHandler({ handler: pds, did: pds.did, pds: "http://mock.test" });
}

function seedPublishedPackage(pds: MockPds, releasePolicy?: Record<string, unknown>): void {
	pds.seedRecord(NSID.packageProfile, SLUG, {
		$type: NSID.packageProfile,
		id: PROFILE_URI,
		type: "emdash-plugin",
		license: "MIT",
		authors: [{ name: "Alice" }],
		security: [{ email: "security@example.com" }],
		slug: SLUG,
		lastUpdated: "2026-01-01T00:00:00.000Z",
		...(releasePolicy && {
			extensions: {
				[NSID.packageProfileExtension]: {
					$type: NSID.packageProfileExtension,
					repository: "https://github.com/example/test-plugin",
					releasePolicy: {
						$type: `${NSID.packageProfileExtension}#releasePolicy`,
						...releasePolicy,
					},
				},
			},
		}),
	});
	pds.seedRecord(NSID.packageRelease, `${SLUG}:1.0.0`, { version: "1.0.0" });
	pds.seedRecord(NSID.packageRelease, `${SLUG}:1.1.0`, { version: "1.1.0" });
}

function publishVersion(pds: MockPds, version: string) {
	const manifest: PluginManifest = {
		id: SLUG,
		version,
		capabilities: [],
		allowedHosts: [],
		storage: {},
		hooks: [],
		routes: [],
		admin: {},
	};
	return publishRelease({
		publisher: buildPublisher(pds),
		did: pds.did,
		manifest,
		checksum: "bciqtestchecksum",
		url: `https://example.com/${SLUG}-${version}.tar.gz`,
		profile: { license: "MIT", authorName: "Alice", securityEmail: "security@example.com" },
	});
}

describe("unpublishPackage", () => {
	it("writes nothing on a dry run", async () => {
		const pds = new MockPds({ did: TEST_DID });
		seedPublishedPackage(pds);

		const result = await unpublishPackage({ publisher: buildPublisher(pds), slug: SLUG });

		expect(result).toMatchObject({ profileUri: PROFILE_URI, deleted: false });
		expect(pds.records.has(PROFILE_URI)).toBe(true);
		expect(pds.callsTo("com.atproto.repo.applyWrites")).toHaveLength(0);
	});

	it("deletes the package profile and leaves every release record", async () => {
		const pds = new MockPds({ did: TEST_DID });
		seedPublishedPackage(pds);

		const result = await unpublishPackage({
			publisher: buildPublisher(pds),
			slug: SLUG,
			apply: true,
		});

		expect(result).toMatchObject({ profileUri: PROFILE_URI, deleted: true });
		expect(pds.records.has(PROFILE_URI)).toBe(false);
		expect([...pds.records.keys()]).toEqual([
			`at://${TEST_DID}/${NSID.packageRelease}/${SLUG}:1.0.0`,
			`at://${TEST_DID}/${NSID.packageRelease}/${SLUG}:1.1.0`,
		]);
	});

	it("reports PACKAGE_NOT_FOUND and writes nothing when the profile is missing", async () => {
		const pds = new MockPds({ did: TEST_DID });
		seedPublishedPackage(pds);
		await unpublishPackage({ publisher: buildPublisher(pds), slug: SLUG, apply: true });
		const writes = pds.callsTo("com.atproto.repo.applyWrites").length;

		await expect(
			unpublishPackage({ publisher: buildPublisher(pds), slug: SLUG, apply: true }),
		).rejects.toMatchObject({ name: "UnpublishError", code: "PACKAGE_NOT_FOUND" });
		expect(pds.callsTo("com.atproto.repo.applyWrites")).toHaveLength(writes);
	});

	it("lets a new version re-create the package but never an already used one", async () => {
		const pds = new MockPds({ did: TEST_DID });
		seedPublishedPackage(pds);
		await unpublishPackage({ publisher: buildPublisher(pds), slug: SLUG, apply: true });

		await expect(publishVersion(pds, "1.1.0")).rejects.toMatchObject({
			code: "RELEASE_ALREADY_PUBLISHED",
		});
		const republished = await publishVersion(pds, "1.2.0");
		expect(republished.profileCreated).toBe(true);
		expect(pds.records.has(PROFILE_URI)).toBe(true);
	});
});

describe("unpublishNotes", () => {
	async function notesFor(releasePolicy?: Record<string, unknown>) {
		const pds = new MockPds({ did: TEST_DID });
		seedPublishedPackage(pds, releasePolicy);
		return unpublishNotes(await unpublishPackage({ publisher: buildPublisher(pds), slug: SLUG }));
	}

	it("says that used version numbers stay used, even with --allow-overwrite", async () => {
		expect((await notesFor()).join("\n")).toContain(
			"Publishing one again, even with `publish --allow-overwrite`, does not bring it back",
		);
	});

	it("names the provenance flag to restore delegated release settings", async () => {
		const required = await notesFor({ requireProvenance: true, approvers: [TEST_DID] });
		const optional = await notesFor({ requireProvenance: false, approvers: [TEST_DID] });

		expect(required.join("\n")).toContain("`emdash-plugin profile setup --provenance required`");
		expect(optional.join("\n")).toContain("`emdash-plugin profile setup --provenance optional`");
	});

	it("skips the profile setup note for a profile that publish created", async () => {
		expect((await notesFor({ requireProvenance: false })).join("\n")).not.toContain(
			"profile setup",
		);
	});
});
