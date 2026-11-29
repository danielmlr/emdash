import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";

import { z } from "zod";

import type { SiteSpec } from "./provider.js";

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_LINES = 5;

export interface MigrationRun {
	site: SiteSpec;
	/** The built project whose `emdash` runs the migrations. */
	projectDir: string;
	/** The provider's arguments for the site's database. */
	target: string[];
	/** The environment of the `emdash migrate` process. */
	env: Record<string, string>;
}

export interface MigrationState {
	pending: number;
	/** Identifies the database; `apply` passes it back so it can't run against another one. */
	fingerprint?: string;
}

/** Runs the core migrations of a project's build against a site's database. */
export interface Migrator {
	status(run: MigrationRun): Promise<MigrationState>;
	apply(run: MigrationRun, state: MigrationState): Promise<{ applied: number }>;
}

const reportSchema = z.object({
	target: z.object({ fingerprint: z.string().min(1) }),
	pending: z.array(z.string()),
	executed: z.array(z.string()),
});

function tail(text: string): string {
	return text.trim().split("\n").slice(-STDERR_TAIL_LINES).join("\n");
}

function runEmdashMigrate(
	run: MigrationRun,
	args: string[],
): Promise<z.infer<typeof reportSchema>> {
	let cli: string;
	try {
		cli = createRequire(join(run.projectDir, "package.json")).resolve("emdash/cli");
	} catch (error) {
		throw new Error(
			`${run.projectDir} has no \`emdash\` installed. Install the project's dependencies first.`,
			{ cause: error },
		);
	}
	return new Promise((resolveReport, reject) => {
		execFile(
			process.execPath,
			[cli, "migrate", ...args, ...run.target, "--json"],
			{ cwd: run.projectDir, env: run.env, maxBuffer: MAX_OUTPUT_BYTES },
			(error, stdout, stderr) => {
				if (error) {
					reject(new Error(`emdash migrate failed: ${tail(stderr) || error.message}`));
					return;
				}
				try {
					resolveReport(reportSchema.parse(JSON.parse(stdout)));
				} catch {
					reject(new Error("emdash migrate printed a report this version can't read."));
				}
			},
		);
	});
}

/** Runs `emdash migrate` from the project's own `emdash`, as its own process. */
export const cliMigrator: Migrator = {
	async status(run) {
		const report = await runEmdashMigrate(run, ["--status"]);
		return { pending: report.pending.length, fingerprint: report.target.fingerprint };
	},
	async apply(run, state) {
		const report = await runEmdashMigrate(
			run,
			state.fingerprint ? ["--expected-target-fingerprint", state.fingerprint] : [],
		);
		return { applied: report.executed.length };
	},
};
