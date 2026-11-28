import { spawn } from "node:child_process";

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

export function run(
	cmd: string,
	args: string[],
	opts: { cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<RunResult> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, {
			cwd: opts.cwd,
			env: opts.env ?? process.env,
			signal: opts.signal,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("error", (e) => resolve({ code: -1, stdout, stderr: stderr + String(e) }));
		child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
	});
}

export async function jj(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
	const r = await run("jj", ["--no-pager", "--color=never", ...args], { cwd, env });
	if (r.code !== 0) throw new Error(`jj ${args.join(" ")} failed:\n${r.stderr || r.stdout}`.trim());
	return r.stdout;
}

export async function jjConfigGet(cwd: string, key: string): Promise<string | undefined> {
	const r = await run("jj", ["--no-pager", "config", "get", key], { cwd });
	return r.code === 0 ? r.stdout.trim() || undefined : undefined;
}
