import { spawn } from "node:child_process";

/** Where a credential came from. stderr names it. */
export type CredentialSource = "environment" | "env file" | "login";

export interface Credential {
	value: string;
	source: CredentialSource;
	/** Such as `CLOUDFLARE_API_TOKEN`, `.env` or `Wrangler profile emdash-fleet-example`. */
	from: string;
}

export interface CommandRun {
	code: number;
	stdout: string;
}

export type RunCommand = (
	command: string,
	args: string[],
	options: { env: NodeJS.ProcessEnv; cwd: string; interactive?: boolean },
) => Promise<CommandRun>;

export const runCommand: RunCommand = (command, args, { env, cwd, interactive }) =>
	new Promise((resolve) => {
		const child = spawn(command, args, {
			env,
			cwd,
			stdio: interactive ? "inherit" : ["ignore", "pipe", "ignore"],
		});
		let stdout = "";
		child.stdout?.on("data", (chunk) => (stdout += String(chunk)));
		child.on("error", () => resolve({ code: -1, stdout: "" }));
		child.on("close", (code) => resolve({ code: code ?? -1, stdout }));
	});

/** A vendor CLI that already holds a login and can print its token. */
export interface VendorLogin {
	/** The variable the token stands in for. */
	readonly variable: string;
	/** What stderr calls it, such as `Wrangler profile emdash-fleet-example`. */
	readonly label: string;
	/** The current token, or undefined without a login. */
	token(): Promise<string | undefined>;
	/** Starts the vendor's own sign-in. Only `init` calls it. */
	signIn(): Promise<boolean>;
}

const CLOUDFLARE_VARIABLES = [
	"CLOUDFLARE_API_TOKEN",
	"CF_API_TOKEN",
	"CLOUDFLARE_API_KEY",
	"CF_API_KEY",
	"CLOUDFLARE_EMAIL",
	"CF_EMAIL",
];

function without(env: NodeJS.ProcessEnv, names: string[]): NodeJS.ProcessEnv {
	const rest = { ...env };
	for (const name of names) delete rest[name];
	return rest;
}

/** The scopes the provider's requests need. Wrangler's default is all of them. */
const WRANGLER_SCOPES = [
	"account:read",
	"user:read",
	"workers:write",
	"workers_scripts:write",
	"workers_routes:write",
	"workers_kv:write",
	"d1:write",
	"zone:read",
];

/** The fleet's own Wrangler profile. Wrangler allows letters, digits, `-` and `_`, up to 64. */
export function wranglerProfile(fleetName: string): string {
	const slug = fleetName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
	return ["emdash-fleet", slug].filter(Boolean).join("-").slice(0, 64);
}

/**
 * `wrangler auth token --json` for the fleet's own profile, never for the
 * default sign-in, which usually has every scope. Only an answer of the type `oauth` counts:
 * Wrangler also returns an API token or a global API key that it finds in the
 * environment or in a `.env` of its own, and those aren't a login.
 */
export function wranglerLogin(options: {
	command: string;
	profile: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	run?: RunCommand;
}): VendorLogin {
	const run = options.run ?? runCommand;
	const env = without(options.env, CLOUDFLARE_VARIABLES);
	return {
		variable: "CLOUDFLARE_API_TOKEN",
		label: `Wrangler profile ${options.profile}`,
		async token() {
			const { code, stdout } = await run(options.command, ["auth", "token", "--json", "--profile", options.profile], {
				env,
				cwd: options.cwd,
			});
			if (code !== 0) return undefined;
			try {
				// Some versions print a notice on stdout before the JSON.
				const answer: unknown = JSON.parse(stdout.slice(stdout.indexOf("{")));
				if (typeof answer !== "object" || answer === null) return undefined;
				if (!("type" in answer) || answer.type !== "oauth") return undefined;
				return "token" in answer && typeof answer.token === "string" ? answer.token : undefined;
			} catch {
				return undefined;
			}
		},
		async signIn() {
			const { code } = await run(options.command, ["auth", "create", options.profile, "--scopes", ...WRANGLER_SCOPES], {
				env: { ...env, WRANGLER_HIDE_BANNER: "true" },
				cwd: options.cwd,
				interactive: true,
			});
			return code === 0;
		},
	};
}

/** `gh auth token`. */
export function ghLogin(options: {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	run?: RunCommand;
}): VendorLogin {
	const run = options.run ?? runCommand;
	// gh prints GH_TOKEN or GITHUB_TOKEN before its own login.
	const env = without(options.env, ["GH_TOKEN", "GITHUB_TOKEN"]);
	return {
		variable: "GITHUB_TOKEN",
		label: "gh auth login",
		async token() {
			const { code, stdout } = await run(
				options.command,
				["auth", "token", "--hostname", "github.com"],
				{ env, cwd: options.cwd },
			);
			return code === 0 ? stdout.trim() || undefined : undefined;
		},
		async signIn() {
			const { code } = await run(options.command, ["auth", "login", "--hostname", "github.com"], {
				env,
				cwd: options.cwd,
				interactive: true,
			});
			return code === 0;
		},
	};
}

/** A credential's variable is set but holds nothing, as a CI secret does that a job can't read. */
export class EmptyCredentialError extends Error {}

/**
 * The environment, then the env files, then the login, when a login may answer.
 * A variable that is set but empty stops the search, so a job with a broken
 * secret never goes on as the person who is signed in on that machine.
 */
export async function findCredential(
	variable: string,
	sources: {
		environment: NodeJS.ProcessEnv;
		files: { path: string; variables: NodeJS.ProcessEnv }[];
		login?: VendorLogin;
	},
): Promise<Credential | undefined> {
	const places = [
		{ variables: sources.environment, source: "environment" as const, from: variable },
		...sources.files
			.toReversed()
			.map(({ path, variables }) => ({ variables, source: "env file" as const, from: path })),
	];
	for (const { variables, source, from } of places) {
		const value = variables[variable];
		if (value === undefined) continue;
		if (!value.trim()) {
			throw new EmptyCredentialError(
				`${variable} is set but empty in ${source === "environment" ? "the environment" : from}.`,
			);
		}
		return { value: value.trim(), source, from };
	}
	const token = await sources.login?.token();
	return token && sources.login
		? { value: token, source: "login", from: sources.login.label }
		: undefined;
}
