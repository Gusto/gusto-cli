import { configPaths } from "./config.ts";
import { ExitCode, type ExitCodeValue } from "./exit-codes.ts";
import { feedbackNudge } from "./feedback-nudge.ts";
import { availableFields, partitionFields, selectFields } from "./field-filter.ts";
import type { GlobalFlags } from "./global-flags.ts";
import {
  type BlockedOn,
  type EnvelopeError,
  type StreamSinks,
  defaultSinks,
  emit,
  outputOptionsFrom,
} from "./output.ts";
import { uuidReason } from "./parse.ts";

export interface CommandContext {
  command: string;
  globals: GlobalFlags;
  /** Runner-resolved stream sinks. Always populated. */
  sinks: StreamSinks;
}

export type CommandResult<T = unknown> =
  | {
      ok: true;
      data: T;
      next?: string;
      /** Optional renderer for `--human` output, as a thunk over this result's data. Applied only
       * when stdout is human mode and no `--fields` projection is in play (a projection changes the
       * data shape the renderer expects). Agent/JSON output ignores it entirely. A thunk keeps this
       * field free of `T`, so a concrete CommandResult stays assignable to CommandResult<unknown>. */
      human?: () => string;
    }
  | {
      ok: false;
      exitCode: ExitCodeValue;
      error: EnvelopeError;
    };

export type CommandHandler<T = unknown> = (ctx: CommandContext) => Promise<CommandResult<T>>;

/** A validator's result: a built request body on success, or a message + blocked_on list on
 * failure. Generic so each command's `validate*` function shares one shape. */
export type ValidationResult<T> = { ok: true; body: T } | { ok: false; message: string; blocked: BlockedOn[] };

export interface RunnerDeps {
  exit: (code: number) => never;
  sinks?: StreamSinks;
  /** Injected clock for the feedback-nudge throttle; tests advance it to cross the 24h window. */
  now?: () => number;
  flush?: (code: number) => Promise<void>;
}

const FLUSH_TIMEOUT_MS = 30_000;

interface EndableStream {
  isTTY?: boolean;
  end: (cb: () => void) => void;
}

// `process.exit` drops whatever a pipe hasn't read yet, which cut piped output off at 64 KB.
export function flushStdout(stream: EndableStream = process.stdout, timeoutMs = FLUSH_TIMEOUT_MS): Promise<void> {
  if (stream.isTTY) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
    try {
      stream.end(() => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export function flushBeforeExit(code: number): Promise<void> {
  // A flush that times out lets the process end on its own, so the status must already be set.
  process.exitCode = code;
  return flushStdout();
}

const defaultDeps: RunnerDeps = {
  exit: (code) => process.exit(code) as never,
  flush: flushBeforeExit,
};

/** Run a command that may mutate state. A bare `--fields` (discovery) is rejected up front,
 * before the handler runs, because discovery introspects output shape and must not trigger a
 * write just to do so — see runReadCommand for the read-only counterpart. */
export function runCommand<T>(
  command: string,
  globals: GlobalFlags,
  handler: CommandHandler<T>,
  deps: RunnerDeps = defaultDeps,
): Promise<never> {
  return run(command, globals, handler, deps, false);
}

/** Run a read-only command. Identical to runCommand except a bare `--fields` lists the available
 * output fields (gh-style discovery) — safe here because the handler has no side effects. */
export function runReadCommand<T>(
  command: string,
  globals: GlobalFlags,
  handler: CommandHandler<T>,
  deps: RunnerDeps = defaultDeps,
): Promise<never> {
  return run(command, globals, handler, deps, true);
}

async function run<T>(
  command: string,
  globals: GlobalFlags,
  handler: CommandHandler<T>,
  deps: RunnerDeps,
  readOnly: boolean,
): Promise<never> {
  const output = outputOptionsFrom(globals);
  const selection = globals.fields;
  const sinks: StreamSinks = deps.sinks ?? defaultSinks;

  let code: ExitCodeValue;
  // The error envelope actually emitted (runner-final), and whether the command short-circuited as a
  // dry-run. Both captured so the feedback nudge classifies off what the caller really saw — a
  // `--fields` projection can turn an ok:true handler result into a usage error, and a thrown handler
  // into an internal_error, neither of which is visible on the raw handler result.
  let emittedError: EnvelopeError | undefined;
  const dryRun = globals.dryRun === true;

  // Discovery (bare `--fields`) is a read-only usage helper. On a mutating command it would
  // otherwise run the handler — performing the write — just to introspect the result's shape,
  // then exit non-zero, which an agent reads as failure and retries (duplicating the record).
  // Reject it before the handler executes; `--fields <list>` is unaffected and still runs. Routed
  // through the shared nudge-then-exit tail below (not an early return) so this usage error nudges
  // like any other.
  if (selection?.mode === "discover" && !readOnly) {
    emittedError = {
      code: "fields_discovery_unsupported",
      message: `\`--fields\` with no value lists output fields and is only available on read commands; \`${command}\` is not one. Pass an explicit list, e.g. \`--fields uuid,email\`.`,
    };
    emit(output, { ok: false, error: emittedError }, deps.sinks);
    code = ExitCode.CliUsage;
  } else {
    try {
      // Carry the dispatched command name on globals so the API client can stamp it as a
      // per-command request header. A fresh object rather than a mutation, so the caller's globals
      // stay untouched.
      const globalsWithCommand: GlobalFlags = { ...globals, command };
      const result = await handler({ command, globals: globalsWithCommand, sinks });
      if (!result.ok) {
        emittedError = result.error;
        emit(output, { ok: false, error: result.error }, deps.sinks);
        code = result.exitCode;
      } else if (selection?.mode === "discover") {
        // gh convention: a bare `--fields` is a usage error — list the available top-level fields
        // on stderr, leave stdout empty, and exit non-zero. Only reached on success; an errored
        // command falls through to the error branch and surfaces its own failure instead.
        writeFieldsHint(availableFields(result.data), deps);
        code = ExitCode.General;
      } else if (selection?.mode === "select") {
        // A requested key that matches nothing in the data is almost always a typo. Surface it as a
        // structured `unknown_fields` envelope (machine-readable like every other runner error) so
        // an agent can recover, rather than silently projecting to an empty result that reads as
        // success. A key in only *some* array rows stays valid, and a genuinely empty result (no
        // fields to validate against) filters cleanly instead of erroring — see partitionFields.
        const { available, unknown } = partitionFields(result.data, selection.keys);
        if (unknown.length > 0) {
          emittedError = {
            code: "unknown_fields",
            message: `Unknown \`--fields\` value(s): ${unknown.join(", ")}. Available: ${available.join(", ")}.`,
            details: { unknown, available },
          };
          emit(output, { ok: false, error: emittedError }, deps.sinks);
          code = ExitCode.CliUsage;
        } else {
          emit(output, { ok: true, data: selectFields(result.data, selection.keys), next: result.next }, deps.sinks);
          code = ExitCode.Success;
        }
      } else {
        // Without `--fields`, successful data passes through untouched. A handler-supplied human
        // renderer is forwarded here only — the projection branches above reshape the data, so the
        // renderer (which expects the full shape) would no longer apply.
        emit(output, { ok: true, data: result.data, next: result.next }, deps.sinks, result.human);
        code = ExitCode.Success;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emittedError = { code: "internal_error", message };
      emit(output, { ok: false, error: emittedError }, deps.sinks);
      code = ExitCode.General;
    }
  }

  // Route agents to `gusto feedback` at two high-signal moments (escape-hatch use, genuine failure).
  // Every exit — including the early fields-discovery rejection above — funnels through this single
  // tail, so the nudge is computed in one place off the runner-final code + emitted error. Stderr
  // only: stdout stays the byte-identical JSON envelope. Best-effort: any failure computing or
  // writing the nudge is swallowed rather than allowed to affect the command.
  try {
    const nudge = await feedbackNudge(
      { command, globals, code, error: emittedError, dryRun },
      { now: deps.now ?? Date.now, configPaths },
    );
    if (nudge) sinks.stderr.write(nudge);
  } catch {
    // never fail a command over its feedback nudge
  }

  await deps.flush?.(code);
  return deps.exit(code);
}

/** A validation failure (exit 7) carrying a caller-supplied message and blocked_on list. `hint` is
 * optional and should name the way out of *this* failure - omit it rather than offer a generic one. */
export function validationFailure(message: string, blocked: BlockedOn[], hint?: string): CommandResult<never> {
  return {
    ok: false,
    exitCode: ExitCode.Validation,
    error: { code: "validation", message, blocked_on: blocked, ...(hint !== undefined ? { hint } : {}) },
  };
}

/** Standard "missing required arguments" validation failure with a blocked_on list. */
export function missingArgs(blocked: BlockedOn[]): CommandResult<never> {
  return validationFailure("missing required arguments", blocked);
}

/** Standard validation failure for an identifier argument that isn't a usable UUID.
 * `hint` is printed verbatim, so any command in it must run as-is - no unfilled placeholders. */
export function invalidUuid(field: string, value: string, hint?: string): CommandResult<never> {
  return validationFailure("invalid arguments", [{ field, reason: uuidReason(value) }], hint);
}

/** Indented, newline-joined list of field names for a stderr hint, or a placeholder when empty. */
function fieldLines(fields: string[]): string {
  return fields.length > 0 ? fields.map((f) => `  ${f}`).join("\n") : "  (no top-level fields available)";
}

/** Print the gh-style "you must specify fields" hint to stderr, listing what's available. */
function writeFieldsHint(fields: string[], deps: RunnerDeps): void {
  const stderr = deps.sinks?.stderr ?? process.stderr;
  stderr.write(`Specify one or more comma-separated fields for \`--fields\`:\n${fieldLines(fields)}\n`);
}

export function notImplementedHandler(commandPath: string): CommandHandler {
  return async () => ({
    ok: false,
    exitCode: ExitCode.General,
    error: {
      code: "not_implemented",
      message: `\`${commandPath}\` is not implemented yet`,
    },
  });
}
