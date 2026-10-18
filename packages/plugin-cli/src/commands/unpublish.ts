/**
 * `emdash-plugin unpublish [slug] [--manifest <path>] [--yes] [--json]`
 *
 * Remove a package from the registry by deleting its
 * `com.emdashcms.experimental.package.profile` record from the publisher's
 * repo. Without `--yes`, prints what would be deleted and exits 0.
 *
 * Without a slug argument the slug comes from `emdash-plugin.jsonc`, with the
 * same publisher check as `update-package`. A slug argument skips the
 * manifest, so a package under a slug the manifest no longer uses can still
 * be removed.
 */

import { isPluginSlug } from "@emdash-cms/plugin-types";
import { FileCredentialStore, PublishingClient } from "@emdash-cms/registry-client";
import { defineCommand } from "citty";
import consola from "consola";
import pc from "picocolors";

import { redirectConsolaToStderr } from "../cli-output.js";
import { loadManifest, MANIFEST_FILENAME, ManifestError } from "../manifest/load.js";
import { checkPublisher, PublisherCheckError } from "../manifest/publisher.js";
import { resumeSession } from "../oauth.js";
import { formatPackageIdentifier, formatPublisherIdentifier } from "../package-identifier.js";
import { unpublishNotes, unpublishPackage, UnpublishError } from "../unpublish/api.js";

export const unpublishCommand = defineCommand({
	meta: {
		name: "unpublish",
		description:
			"Remove a package from the registry by deleting its package profile. Release records stay, so published version numbers can't be reused.",
	},
	args: {
		slug: {
			type: "positional",
			required: false,
			description: "Slug of the package to unpublish. Defaults to the slug in the manifest.",
		},
		manifest: {
			type: "string",
			description: `Path to emdash-plugin.jsonc, or the directory containing it, when no slug is given. Defaults to ./${MANIFEST_FILENAME}.`,
		},
		yes: {
			type: "boolean",
			description:
				"Delete the package profile. Without this flag, the command runs as a dry-run: prints what would be deleted and exits 0 without writing.",
			default: false,
		},
		json: {
			type: "boolean",
			description:
				"Emit a single-line JSON object on stdout instead of human output. Success: {profile, deleted}. Failure: {error: {code, message}}. Human-readable progress goes to stderr.",
		},
	},
	async run({ args }) {
		const restoreReporters = args.json ? redirectConsolaToStderr() : null;
		let exitCode = 0;
		try {
			await runUnpublish(args);
		} catch (error) {
			exitCode = 1;
			handleUnpublishError(error, args.json);
		} finally {
			restoreReporters?.();
		}
		if (exitCode !== 0) process.exit(exitCode);
	},
});

interface UnpublishArgs {
	slug?: string;
	manifest?: string;
	yes?: boolean;
	json?: boolean;
}

async function runUnpublish(args: UnpublishArgs): Promise<void> {
	if (args.slug !== undefined && !isPluginSlug(args.slug)) {
		throw new CliError(
			`"${args.slug}" is not a valid plugin slug. A slug starts with a lowercase letter, followed by lowercase letters, digits, "-" or "_".`,
			"INVALID_INPUT",
		);
	}
	const manifest = args.slug === undefined ? await readManifest(args.manifest) : undefined;
	const slug = args.slug ?? manifest!.slug;

	const credentials = new FileCredentialStore();
	const session = await credentials.current();
	if (!session) {
		throw new CliError("Not logged in. Run: emdash-plugin login <handle-or-did>", "NOT_LOGGED_IN");
	}
	consola.info(
		`Publisher: ${pc.bold(formatPublisherIdentifier(session.handle ?? session.did))} (${pc.dim(session.did)})`,
	);

	if (manifest) {
		try {
			const check = await checkPublisher({
				manifestPublisher: manifest.publisher,
				sessionDid: session.did,
			});
			if (check.kind === "mismatch") {
				throw new CliError(
					`Manifest pins publisher to ${pc.bold(check.pinnedDisplay)} (${check.pinnedDid}), but the active session is ${session.did}. ` +
						`Either switch sessions (\`emdash-plugin switch ${check.pinnedDid}\`), or edit the manifest if you are transferring the plugin to a new publisher.`,
					"MANIFEST_PUBLISHER_MISMATCH",
				);
			}
		} catch (error) {
			if (error instanceof PublisherCheckError) {
				throw new CliError(error.message, error.code);
			}
			throw error;
		}
	}

	const oauthSession = await resumeSession(session.did);
	const publisher = PublishingClient.fromHandler({
		handler: oauthSession,
		did: session.did,
		pds: session.pds,
	});

	const result = await unpublishPackage({ publisher, slug, apply: args.yes ?? false });

	if (args.json) {
		process.stdout.write(
			`${JSON.stringify({ profile: result.profileUri, deleted: result.deleted })}\n`,
		);
		return;
	}

	const identifier = formatPackageIdentifier(session.handle ?? session.did, slug);
	console.log();
	if (result.deleted) {
		consola.success(`Unpublished ${pc.bold(identifier)}`);
		consola.info(`Deleted: ${pc.dim(result.profileUri)}`);
	} else {
		console.log(pc.bold(`Unpublish ${identifier} (dry-run)`));
		consola.info(`Would delete: ${pc.dim(result.profileUri)}`);
	}
	console.log();
	for (const note of unpublishNotes(result)) {
		console.log(`  - ${note}`);
	}
	console.log();
	if (!result.deleted) {
		consola.info(
			`Dry-run complete. Re-run with ${pc.bold("--yes")} to delete the package profile.`,
		);
	}
}

async function readManifest(path: string | undefined) {
	try {
		const { manifest, path: resolvedPath } = await loadManifest(path ?? `./${MANIFEST_FILENAME}`);
		consola.info(`Loaded manifest: ${pc.dim(resolvedPath)}`);
		return manifest;
	} catch (error) {
		if (error instanceof ManifestError) {
			throw new CliError(error.message, error.code);
		}
		throw error;
	}
}

function handleUnpublishError(error: unknown, jsonMode: boolean | undefined): void {
	let code = "INTERNAL_ERROR";
	let message: string;
	if (error instanceof UnpublishError || error instanceof CliError) {
		code = error.code;
		message = error.message;
		consola.error(error.message);
	} else if (error instanceof Error) {
		message = error.message;
		consola.error(error);
	} else {
		message = String(error);
		consola.error(error);
	}
	if (jsonMode) {
		process.stdout.write(`${JSON.stringify({ error: { code, message } })}\n`);
	}
}

class CliError extends Error {
	override readonly name = "CliError";
	constructor(
		message: string,
		readonly code: string,
	) {
		super(message);
	}
}
