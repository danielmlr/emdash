/**
 * Prototype of `emdash-fleet init`. Not wired into the CLI: it runs on its own
 * so the prompts and the credential order can be tried without a build.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";

import * as clack from "@clack/prompts";

import {
	type Credential,
	EmptyCredentialError,
	findCredential,
	ghLogin,
	type VendorLogin,
	wranglerLogin,
	wranglerProfile,
} from "./login.ts";

const API = process.env.PROTOTYPE_CLOUDFLARE_API ?? "https://api.cloudflare.com/client/v4";
const GITHUB_API = process.env.PROTOTYPE_GITHUB_API ?? "https://api.github.com";
const SITE_KEY = /^[a-z][a-z0-9-]{0,39}$/;
const ACCOUNT_ID = /^[0-9a-f]{32}$/;
/** Without an account ID, the dashboard asks for the account first. */
const tokenLink = (accountId = ":account") =>
	`https://dash.cloudflare.com/?to=/${accountId}/api-tokens&permissionGroupKeys=${encodeURIComponent(
	JSON.stringify(
		["workers_scripts", "workers_kv_storage", "workers_r2", "d1", "workers_routes"].map((key) => ({
			key,
			type: "edit",
		})),
	),
)}&name=${encodeURIComponent("emdash-fleet")}`;

const GUIDE_TOKEN = "https://docs.emdashcms.com/deployment/fleet/#create-the-cloudflare-token";

const { values } = parseArgs({
	options: {
		config: { type: "string" },
		name: { type: "string" },
		"account-id": { type: "string" },
		site: { type: "string" },
		url: { type: "string" },
		layout: { type: "string" },
		project: { type: "string" },
		repository: { type: "string" },
		yes: { type: "boolean", short: "y" },
	},
});

const configPath = resolve(values.config ?? "fleet.config.ts");
const fleetDir = dirname(configPath);
const interactive = !values.yes && process.stdin.isTTY === true && !process.env.CI;

let written = false;

class InputError extends Error {}

function answered<Value>(value: Value | symbol): Value {
	if (clack.isCancel(value)) {
		clack.cancel(
			written ? `Stopped. ${basename(configPath)} is written.` : "Cancelled. Nothing was written.",
		);
		process.exit(0);
	}
	return value as Value;
}

const checks: Record<string, (value: string) => string | undefined> = {
	name: (value) => (value ? undefined : "Fleet name is required"),
	"account-id": (value) =>
		ACCOUNT_ID.test(value) ? undefined : "An account ID has 32 hexadecimal characters",
	site: (value) =>
		SITE_KEY.test(value)
			? undefined
			: "Use up to 40 lower-case letters, digits and hyphens, starting with a letter",
	url: (value) => {
		try {
			return new URL(value).protocol === "https:" ? undefined : "Must start with https://";
		} catch {
			return "Must start with https://";
		}
	},
	layout: (value) =>
		value === "shared" || value === "repo" ? undefined : "Must be shared or repo",
	project: (value) => (value ? undefined : "The project's directory is required"),
	repository: (value) =>
		/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(value)
			? undefined
			: "Must look like https://github.com/<owner>/<repository>",
};

type Field = keyof typeof values & string;

/** A flag is a final answer and skips its prompt. */
async function field(
	name: Field,
	prompt: { message: string; placeholder?: string; initialValue?: string },
): Promise<string> {
	const flag = values[name];
	if (typeof flag === "string") {
		const problem = checks[name]?.(flag.trim());
		if (problem) throw new InputError(`--${name}: ${problem}`);
		return flag.trim();
	}
	const text = answered(
		await clack.text({ ...prompt, validate: (value) => checks[name]?.((value ?? "").trim()) }),
	);
	return text.trim();
}

function envFiles() {
	return [".env", ".env.local"]
		.map((name) => resolve(fleetDir, name))
		.filter((path) => existsSync(path))
		.map((path) => ({ path: basename(path), variables: parseEnv(readFileSync(path, "utf8")) }));
}

const find = (login: VendorLogin) =>
	findCredential(login.variable, { environment: process.env, files: envFiles(), login });

async function get(url: string, token: string): Promise<{ status: number; body: any }> {
	try {
		const response = await fetch(url, {
			headers: { authorization: `Bearer ${token}`, "user-agent": "emdash-fleet" },
			redirect: "error",
			signal: AbortSignal.timeout(30_000),
		});
		return { status: response.status, body: await response.json().catch(() => undefined) };
	} catch {
		return { status: 0, body: undefined };
	}
}

/** Opens a page in the browser. Resolves to false when no browser could be started. */
function openPage(url: string): Promise<boolean> {
	const [command, ...args] = process.env.PROTOTYPE_OPEN
		? [process.env.PROTOTYPE_OPEN]
		: process.platform === "darwin"
			? ["open"]
			: process.platform === "win32"
				? ["rundll32", "url.dll,FileProtocolHandler"]
				: ["xdg-open"];
	return new Promise((done) => {
		const child = spawn(command!, [...args, url], { stdio: "ignore" });
		child.on("error", () => done(false));
		child.on("close", (code) => done(code === 0));
	});
}

/** Copies text with the system's own tool. Resolves to false without one. */
async function copyText(text: string): Promise<boolean> {
	const tools: string[][] = process.env.PROTOTYPE_COPY
		? [[process.env.PROTOTYPE_COPY]]
		: process.platform === "darwin"
			? [["pbcopy"]]
			: process.platform === "win32"
				? [["clip"]]
				: [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]];
	for (const [command, ...args] of tools) {
		const copied = await new Promise<boolean>((done) => {
			const child = spawn(command!, args, { stdio: ["pipe", "ignore", "ignore"] });
			child.on("error", () => done(false));
			child.on("close", (code) => done(code === 0));
			child.stdin.on("error", () => done(false));
			child.stdin.end(text);
		});
		if (copied) return true;
	}
	return false;
}

/** The link is several lines long, so it is printed only when opening or copying it fails. */
async function offerTokenForm(link: string): Promise<void> {
	let next = "open";
	let message = "The token form, with the permissions filled in";
	while (true) {
		const choice = answered(
			await clack.select({
				message,
				options: [
					{ value: "open", label: "Open it in your browser" },
					{ value: "copy", label: "Copy the link", hint: "for another browser or profile" },
					{ value: "done", label: "Continue" },
				],
				initialValue: next,
			}),
		);
		if (choice === "done") return;
		const worked = choice === "open" ? await openPage(link) : await copyText(link);
		if (!worked) {
			clack.log.message(`That didn't work here. The link:\n${link}`);
			message = "Use the link above";
		} else if (choice === "open") message = "✓ Opened in your browser. Wrong one? Copy the link instead";
		else message = "✓ Link copied. Paste it into your browser";
		next = "done";
	}
}

/** Asks until there is a credential, or the person goes on without one. */
async function obtain(
	login: VendorLogin,
	words: { service: string; tool: string; link: string; beforeSignIn?: string; afterSignIn?: string },
): Promise<Credential | undefined> {
	while (true) {
		const spinner = clack.spinner();
		spinner.start(`Looking for a ${words.service} sign-in`);
		let found: Credential | undefined;
		try {
			found = await find(login);
		} catch (error) {
			// A running spinner keeps the process alive.
			spinner.stop(`Can't sign in to ${words.service}`);
			throw error;
		}
		if (found) {
			spinner.stop(`Using ${found.source === "login" ? `your ${found.from}` : `${login.variable} from ${found.source === "environment" ? "the environment" : found.from}`}`);
			return found;
		}
		spinner.stop(`Not signed in to ${words.service}`);
		const choice = answered(
			await clack.select({
				message: `How do you want to sign in to ${words.service}?`,
				options: [
					{ value: "login", label: `Sign in with ${words.tool}`, hint: "opens your browser" },
					{ value: "token", label: "Use an API token", hint: "the way to go for CI" },
					{ value: "later", label: "Do this later" },
				],
			}),
		);
		if (choice === "later") return undefined;
		if (choice === "login") {
			if (words.beforeSignIn) clack.log.info(words.beforeSignIn);
			if (!(await login.signIn())) clack.log.warn(`${words.tool} didn't finish the sign-in.`);
			else if (words.afterSignIn) clack.log.info(words.afterSignIn);
			continue;
		}
		await offerTokenForm(words.link);
		clack.log.message(
			`Put it into ${resolve(fleetDir, ".env")} as\n${login.variable}=<token>\nand keep that file out of Git.`,
		);
		answered(await clack.confirm({ message: "Is the token in place?", initialValue: true }));
	}
}

async function chooseAccount(token: string): Promise<string> {
	const flag = values["account-id"];
	if (flag) return field("account-id", { message: "" });
	const { body } = await get(`${API}/accounts?per_page=50`, token);
	const accounts: { id: string; name: string }[] = body?.result ?? [];
	if (accounts.length === 0) return field("account-id", { message: "Cloudflare account ID" });
	if (accounts.length === 1) {
		clack.log.info(`Cloudflare account: ${accounts[0]!.name}`);
		return accounts[0]!.id;
	}
	// Several accounts are always a question: the login alone doesn't say which one is meant.
	return answered(
		await clack.select({
			message: "Which Cloudflare account holds the sites?",
			options: accounts.map(({ id, name }) => ({ value: id, label: name, hint: id })),
		}),
	);
}

async function checkCloudflare(token: string, account: string, hostname: string): Promise<boolean> {
	const spinner = clack.spinner();
	spinner.start("Checking what the sign-in reaches");
	const base = `${API}/accounts/${account}`;
	const reads: [string, string][] = [
		["Workers", `${base}/workers/scripts`],
		["D1", `${base}/d1/database?per_page=10`],
		["R2", `${base}/r2/buckets?per_page=10`],
		["KV", `${base}/storage/kv/namespaces?per_page=10`],
	];
	const answers = await Promise.all(
		reads.map(async ([label, url]) => ({ label, ...(await get(url, token)) })),
	);
	const zones = await get(`${API}/zones?account.id=${account}&per_page=50`, token);
	const names: string[] = (zones.body?.result ?? []).map((zone: { name: string }) => zone.name);
	const zone = names.some((name) => hostname === name || hostname.endsWith(`.${name}`));
	const refused = answers.filter((answer) => answer.status !== 200);
	spinner.stop(refused.length ? "Something is missing" : "Can read Workers, D1, R2 and KV");
	for (const { label, status } of refused) {
		clack.log.error(`${label}: Cloudflare answered HTTP ${status} for this account.`);
	}
	if (!zone) clack.log.warn(`No zone in this account covers ${hostname}. A custom domain needs one.`);
	return refused.length === 0;
}

function configText(answers: Record<string, string>): string {
	const repo = answers.layout === "repo";
	return `import { cloudflare } from "@emdash-cms/cloudflare/fleet";
import { defineFleet${repo ? ", github" : ""} } from "@emdash-cms/fleet";

export default defineFleet({
	name: ${JSON.stringify(answers.name)},
	provider: cloudflare({ accountId: ${JSON.stringify(answers.accountId)} }),
${repo ? "\trepositoryHosts: [github()],\n" : ""}	sites: {
		${JSON.stringify(answers.site)}: {
			url: ${JSON.stringify(answers.url)},
			layout: ${JSON.stringify(answers.layout)},
			${repo ? `repository: ${JSON.stringify(answers.repository)}` : `project: ${JSON.stringify(answers.project)}`},
		},
	},
});
`;
}

/** The packages the written config imports that Node can't find from its directory. */
function missingPackages(): string[] {
	const found = (name: string) => {
		for (let dir = fleetDir; ; dir = dirname(dir)) {
			if (existsSync(resolve(dir, "node_modules", name, "package.json"))) return true;
			if (dir === dirname(dir)) return false;
		}
	};
	return ["@emdash-cms/fleet", "@emdash-cms/cloudflare"].filter((name) => !found(name));
}

/** `wx` fails when the file appeared after the check, so nothing is overwritten by accident. */
function writeConfig(text: string, overwrite: boolean): void {
	writeFileSync(configPath, text, { flag: overwrite ? "w" : "wx" });
	written = true;
}

async function unattended(): Promise<void> {
	const repo = values.layout === "repo";
	const needed: Field[] = ["name", "account-id", "site", "url", "layout", repo ? "repository" : "project"];
	const missing = needed.filter((name) => values[name] === undefined);
	if (missing.length > 0) {
		throw new InputError(
			`Without a terminal, or with --yes, init needs ${missing.map((name) => `--${name}`).join(", ")}.`,
		);
	}
	if (existsSync(configPath)) throw new InputError(`${configPath} exists already.`);
	const [name, accountId, site, url, layout] = await Promise.all(
		needed.slice(0, 5).map((option) => field(option, { message: "" })),
	);
	const last = await field(needed[5]!, { message: "" });
	writeConfig(
		configText({ name: name!, accountId: accountId!, site: site!, url: url!, layout: layout!, repository: last, project: last }),
		false,
	);
	console.error(`Wrote ${configPath}`);
}

async function wizard(): Promise<void> {
	clack.intro("Set up your fleet");
	let overwrite = false;
	if (existsSync(configPath)) {
		overwrite = answered(
			await clack.confirm({
				message: `${basename(configPath)} exists already. Replace it?`,
				initialValue: false,
			}),
		);
		if (!overwrite) {
			clack.cancel(`Kept ${basename(configPath)}. Nothing was written.`);
			return;
		}
	}

	clack.log.step("Step 1 of 3: Your fleet and its first site");
	const name = await field("name", { message: "Fleet name", placeholder: "example-agency" });
	clack.log.message(
		`Now one site to start with. You add the others to ${basename(configPath)} later, so you won't be asked for them here.`,
	);
	const site = await field("site", { message: "Short name for this site, used in commands and resource names", placeholder: "bakery" });
	const url = await field("url", { message: "URL of this site", placeholder: "https://bakery.example.com" });
	const running = answered(
		await clack.confirm({
			message: "Is this site already running?",
			active: "Yes",
			inactive: "No, it's new",
			initialValue: false,
		}),
	);
	const layout = values.layout
		? await field("layout", { message: "" })
		: answered(
				await clack.select({
					message: "How is this site built?",
					options: [
						{ value: "shared", label: "From a project it shares with other sites" },
						{ value: "repo", label: "From a repository of its own" },
					],
				}),
			);
	const project =
		layout === "shared"
			? await field("project", { message: "Where is the project?", initialValue: "./site" })
			: "";
	const repository =
		layout === "repo"
			? await field("repository", {
					message: "Its repository on GitHub",
					placeholder: "https://github.com/example-agency/bakery-site",
				})
			: "";

	clack.log.step("Step 2 of 3: Cloudflare");
	const cloudflare = await obtain(
		wranglerLogin({
			command: process.env.PROTOTYPE_WRANGLER ?? "wrangler",
			profile: wranglerProfile(name),
			cwd: fleetDir,
			env: process.env,
		}),
		{
			service: "Cloudflare",
			tool: "Wrangler",
			beforeSignIn:
				"On Cloudflare's page, choose only the account that holds the sites, then authorize.",
			afterSignIn:
				"Signed in. You can skip `wrangler auth activate`: the fleet commands find this profile by themselves.",
			link: tokenLink(values["account-id"]),
		},
	);
	const accountId = cloudflare
		? await chooseAccount(cloudflare.value)
		: await field("account-id", { message: "Cloudflare account ID" });
	let ready =
		cloudflare !== undefined &&
		(await checkCloudflare(cloudflare.value, accountId, new URL(url).hostname));

	clack.log.step("Step 3 of 3: GitHub");
	if (layout === "shared") clack.log.info("Not needed: no site has a repository of its own.");
	else {
		const github = await obtain(
			ghLogin({ command: process.env.PROTOTYPE_GH ?? "gh", cwd: fleetDir, env: process.env }),
			{
				service: "GitHub",
				tool: "the GitHub CLI",
				link: "https://github.com/settings/personal-access-tokens/new",
			},
		);
		if (github) {
			const { status, body } = await get(`${GITHUB_API}/user`, github.value);
			if (status === 200) clack.log.success(`Signed in to GitHub as ${body?.login}`);
			else clack.log.error(`GitHub answered HTTP ${status}.`);
			ready &&= status === 200;
		} else ready = false;
	}

	writeConfig(configText({ name, accountId, site, url, layout, project, repository }), overwrite);
	clack.log.success(`Wrote ${basename(configPath)}`);
	const missing = missingPackages();
	clack.note(
		[
			...(missing.length > 0
				? ["Install what the config needs in this directory first:", `npm install --save-dev ${missing.join(" ")}`, ""]
				: []),
			...(running
				? [
						...(layout === "shared"
							? [
									`If its Worker or database isn't named emdash-${site}, add the real names under \`resources\` in ${basename(configPath)}.`,
								]
							: []),
						"Check the site. This changes nothing:",
						`npx emdash-fleet adopt ${site}`,
					]
				: [
						layout === "repo"
							? "Add `template` to the site's entry, then create the site:"
							: existsSync(resolve(fleetDir, project))
								? `Build the project in ${project}, then create the site:`
								: `Put an EmDash project into ${project} and build it, then create the site:`,
						`npx emdash-fleet provision ${site} --admin <email>`,
					]),
			"",
			`More sites? Add each one under \`sites\` in ${basename(configPath)}.`,
		].join("\n"),
		"Next steps",
	);
	if (cloudflare?.source === "login") {
		const now = answered(
			await clack.confirm({
				message:
					"Will CI run these commands too? It needs an API token of its own.",
				active: "Yes",
				inactive: "Not now",
				initialValue: false,
			}),
		);
		if (now) {
			await offerTokenForm(tokenLink(accountId));
			clack.log.message(
				"In the form, change All Domains to the sites' domains and choose when the token expires. Save the token as the CI secret CLOUDFLARE_API_TOKEN.",
			);
		} else clack.log.message(`You can do it later: ${GUIDE_TOKEN}`);
	}
	clack.outro(
		ready
			? `Setup is done. ${site} ${running ? "isn't checked" : "doesn't exist"} yet: follow the next steps above`
			: `${basename(configPath)} is written, but a sign-in is still missing or incomplete (see above)`,
	);
}

try {
	await (interactive ? wizard() : unattended());
} catch (error) {
	if (!(error instanceof InputError || error instanceof EmptyCredentialError)) throw error;
	console.error(error.message);
	process.exitCode = 2;
}
