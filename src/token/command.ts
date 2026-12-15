/**
 * The `<tool>:token` command (RFC-0026 §6): write a new random token over the one in `.env`, the
 * only command that may overwrite it.
 *
 * - It prints no secret, only the key name and what to do next.
 * - `--show` prints the new value once, and only to an interactive terminal: it is refused (before
 *   anything changes) when stdout is not a TTY, when `CI` is set, or with `--json`, because those
 *   outputs end up in logs.
 * - Every bearer client and every session cookie stops working at the next server start: the
 *   cookie key is derived from the token. In Docker mode `.env` reaches the container through the
 *   bind mount, and `npm run dev` restarts when `.env` changes.
 *
 * @module
 */
import { type AnyCommand, defineCommand, EXIT } from '@strutvane/framework/console'
import { type RotateTarget, readEnvValue, rotateEnvToken } from './rotate.ts'

/**
 * What one tool's command needs.
 *
 * @example
 * tokenCommand({ name: 'inspector:token', key: 'INSPECTOR_TOKEN', section, comment, signIn: '/_strutvane/inspector/login' })
 */
export interface TokenCommandOptions extends RotateTarget {
  /** The command name, e.g. `inspector:token`. */
  readonly name: string
  /** Where the tool's sign-in form is, for the closing hint. */
  readonly signIn: string
}

/**
 * Create the rotation command.
 *
 * @example
 * export default [tokenCommand(options)]
 */
export function tokenCommand(options: TokenCommandOptions): AnyCommand {
  return defineCommand({
    name: options.name,
    description: `Write a new random ${options.key} to .env (signs every session out)`,
    details: `Replaces ${options.key} in .env with 32 new random bytes and prints only the key name. Restart the server afterwards (npm run dev restarts when .env changes); every script and browser session that used the old token is signed out. The value never goes into .env.example.`,
    flags: {
      show: {
        type: 'boolean',
        description: 'Print the new token once (only to an interactive terminal; refused in CI)',
      },
    },
    examples: [`node strut ${options.name}`, `node strut ${options.name} --show`],
    async run(ctx) {
      const show = ctx.flags.show === true
      const ci = (ctx.services.env['CI'] ?? '').trim()
      if (show && (!ctx.services.isTTY || ctx.out.json || (ci !== '' && ci !== 'false'))) {
        ctx.out.warn(
          `--show prints the token only to an interactive terminal, never in CI, --json or piped output (those end up in logs). Nothing was changed. Run it again without --show and read ${options.key} from .env.`,
        )
        return { exitCode: EXIT.USAGE, data: { key: options.key, rotated: false } }
      }
      const root = ctx.requireProject().root
      const committed = await rotateEnvToken(root, options)
      if (!committed) {
        ctx.out.warn(
          `${options.key} could not be written to .env. Check that .env is writable, then run node strut ${options.name} again.`,
        )
        return { exitCode: EXIT.FAILURE, data: { key: options.key, rotated: false } }
      }
      ctx.out.success(`A new ${options.key} was written to .env.`)
      ctx.out.info(
        `Restart the server (npm run dev restarts on .env changes). Every session and script using the old token is now signed out. Sign in again at ${options.signIn}.`,
      )
      if (show) {
        const value = await readEnvValue(root, options.key)
        if (value !== undefined) ctx.out.line(value)
      }
      return { data: { key: options.key, rotated: true } }
    },
  })
}
