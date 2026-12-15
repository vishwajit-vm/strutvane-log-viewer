/**
 * The log viewer's commands (package.json `strutvane.commands`):
 *
 * - `node strut log-viewer:token`: write a new random `LOG_VIEWER_TOKEN` to `.env` (RFC-0026 §6).
 *
 * @module
 */
import type { AnyCommand } from '@strutvane/framework/console'
import { TOKEN_ENV_COMMENT, TOKEN_ENV_SECTION } from './installer.ts'
import { tokenCommand } from './token/command.ts'

/**
 * The commands, as the framework's CLI loads them.
 *
 * @example
 * // node strut log-viewer:token
 */
export const commands: readonly AnyCommand[] = Object.freeze([
  tokenCommand({
    name: 'log-viewer:token',
    key: 'LOG_VIEWER_TOKEN',
    section: TOKEN_ENV_SECTION,
    comment: TOKEN_ENV_COMMENT,
    signIn: '/_strutvane/logs/login',
  }),
])

export default commands
