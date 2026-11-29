/**
 * Deletes the publisher's `com.emdashcms.experimental.package.profile` record
 * for one slug. The aggregator treats that deletion as the package's removal
 * and hides every release of it. Release records and their bundles stay in
 * the publisher's repo, which is what keeps `publish` from reusing a version
 * number after a later re-publish.
 */

import { ClientResponseError } from "@atcute/client";
import type { PublishingClient } from "@emdash-cms/registry-client";
import { NSID } from "@emdash-cms/registry-lexicons";

export type UnpublishErrorCode = "PACKAGE_NOT_FOUND";

export class UnpublishError extends Error {
	override readonly name = "UnpublishError";
	readonly code: UnpublishErrorCode;

	constructor(code: UnpublishErrorCode, message: string) {
		super(message);
		this.code = code;
	}
}

export interface UnpublishOptions {
	publisher: PublishingClient;
	/** The plugin's slug (rkey of the profile record). */
	slug: string;
	/** When `true`, delete the profile. Otherwise only read it. */
	apply?: boolean;
}

/**
 * Delegated release settings stored by `profile setup`. A profile that
 * `publish` creates again carries none of them.
 */
export interface ReleaseSettings {
	requireProvenance: boolean;
	confirmation: "always" | "escalation-only";
}

export interface UnpublishResult {
	profileUri: string;
	deleted: boolean;
	releaseSettings: ReleaseSettings | null;
}

export async function unpublishPackage(options: UnpublishOptions): Promise<UnpublishResult> {
	const profileUri = `at://${options.publisher.did}/${NSID.packageProfile}/${options.slug}`;

	let profile: { value: unknown };
	try {
		profile = await options.publisher.getRecord({
			collection: NSID.packageProfile,
			rkey: options.slug,
		});
	} catch (error) {
		if (error instanceof ClientResponseError && error.error === "RecordNotFound") {
			throw new UnpublishError(
				"PACKAGE_NOT_FOUND",
				`No package record at ${profileUri}. Nothing was unpublished.`,
			);
		}
		throw error;
	}

	const releaseSettings = readReleaseSettings(profile.value);
	if (options.apply !== true) {
		return { profileUri, deleted: false, releaseSettings };
	}

	await options.publisher.applyWrites({
		writes: [{ op: "delete", collection: NSID.packageProfile, rkey: options.slug }],
	});
	return { profileUri, deleted: true, releaseSettings };
}

/** What unpublishing does and what it leaves in place, one line each. */
export function unpublishNotes(result: UnpublishResult): string[] {
	const notes = [
		"Registry search, `emdash-plugin info`, the plugins site and the admin plugin browser stop listing the package once the registry processes the deletion. The plugins site can serve a cached page for a few minutes.",
		"New installs fail.",
		"Sites that installed the plugin keep running their copy. The admin offers them no updates.",
		"Release records and their bundles stay in your repository and remain publicly readable.",
		"Published version numbers stay used. Publishing one again, even with `publish --allow-overwrite`, does not bring it back, so a re-publish needs a new version.",
	];
	if (result.releaseSettings) {
		const { requireProvenance, confirmation } = result.releaseSettings;
		const provenance = requireProvenance ? "required" : "optional";
		notes.push(
			`This package has delegated release settings. A profile that \`publish\` creates again does not carry them: run \`emdash-plugin profile setup --provenance ${provenance} --confirmation ${confirmation}\` after re-publishing.`,
		);
	}
	return notes;
}

/**
 * `profile setup` always stores approvers; a profile created by `publish`
 * only stores `requireProvenance: false`, which a re-publish recreates.
 */
function readReleaseSettings(profile: unknown): ReleaseSettings | null {
	if (!isRecord(profile) || !isRecord(profile.extensions)) return null;
	const extension = profile.extensions[NSID.packageProfileExtension];
	if (!isRecord(extension) || !isRecord(extension.releasePolicy)) return null;
	const policy = extension.releasePolicy;
	const requireProvenance = policy.requireProvenance === true;
	if (!requireProvenance && policy.approvers === undefined && policy.confirmation === undefined) {
		return null;
	}
	return {
		requireProvenance,
		confirmation: policy.confirmation === "always" ? "always" : "escalation-only",
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
