import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { spawnAndWait } from "../util/spawn.js";
import { appEnv, logTail } from "./server.js";

const SIGN_IN_TIMEOUT_MS = 3 * 60_000;

export interface SignInOptions {
  /** `app.sign_in`, run through the shell. */
  command: string;
  cwd: string;
  port: number;
  portEnv: string;
  passEnv?: string[];
  /** Where the app answers, for the command as FACTORY_APP_URL. */
  url: string;
  /** Where the command writes the session, given to it as FACTORY_SESSION_FILE. */
  session: string;
  logFile: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Sign a test user in to the running app with the project's own command, which writes a Playwright
 * storage state to `session`. It runs code from the run's branch, so it gets the app's environment
 * and nothing more. Returns why there is no session, or undefined. The first line of a problem can
 * reach the PR; the command's output comes after it.
 */
export async function signIn(options: SignInOptions): Promise<string | undefined> {
  const { command, cwd, session, logFile, signal, timeoutMs = SIGN_IN_TIMEOUT_MS } = options;
  mkdirSync(dirname(logFile), { recursive: true });
  // Only a session this command wrote counts.
  rmSync(session, { force: true });
  const log = openSync(logFile, "w");
  let code: number | null;
  try {
    const exit = await spawnAndWait(command, [], {
      cwd,
      env: { ...appEnv(process.env, options.portEnv, options.port, options.passEnv), FACTORY_APP_URL: options.url, FACTORY_SESSION_FILE: session },
      log,
      timeoutMs,
      signal,
      shell: true,
    });
    code = exit.code;
    appendFileSync(logFile, exit.stdout);
  } catch (err) {
    return `the command did not run (${(err as NodeJS.ErrnoException).code ?? "spawn failed"})`;
  } finally {
    closeSync(log);
  }
  const why = signal?.aborted
    ? "capture was cancelled"
    : code === null
      ? `the command took longer than ${Math.round(timeoutMs / 1000)}s and was stopped`
      : code !== 0
        ? `the command ended with code ${code}`
        : sessionProblem(session);
  return why && `${why}\n${logTail(logFile)}`.trim();
}

/** Why the file is not a session the browser can start from, or undefined. */
function sessionProblem(file: string): string | undefined {
  let state: { cookies?: unknown; origins?: unknown } | null;
  try {
    state = JSON.parse(readFileSync(file, "utf8")) as typeof state;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "the command wrote no session to $FACTORY_SESSION_FILE" : "the session file is not valid JSON";
  }
  const filled = (list: unknown) => Array.isArray(list) && list.length > 0;
  return filled(state?.cookies) || filled(state?.origins) ? undefined : "the session file holds no cookies or storage, so nobody is signed in";
}
