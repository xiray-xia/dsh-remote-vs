/**
 * The helper's `sandbox` RPC — wire schema and request shape.
 *
 * Remote worlds confine a command through the *deployed helper*, not through
 * the Host's `ctx.sandbox`: the helper is the official `dsh-ssh` helper, whose
 * `sandbox` method resolves the per-call policy on the target machine and asks
 * that machine's sandbox provider (`bwrap` on Linux) for the enforcing argv —
 * the same call official `dsh-sandbox-ssh` makes. The command therefore runs
 * under the mode and roots the call resolved on the Host, on the machine that
 * owns the files, and a host that cannot confine refuses the command instead
 * of running it unconfined.
 */
import { z } from 'zod'
import type { ConfinedArgv } from '@deepseek-ai/dsh-sandbox'

/**
 * One runner-failure rule, exactly as `@deepseek-ai/dsh-sandbox` defines it.
 *
 * Structural on purpose: the helper answers with the provider's own object, so
 * this schema validates the fields the executor classifies against and does not
 * depend on the provider's TypeScript identity.
 */
const runnerFailureRuleSchema = z.object({
  allowedExitCodes: z.array(z.number().int()).optional(),
  fatalSignatures: z.array(z.string()),
  informationalLines: z.array(z.string()).optional(),
})

/**
 * The helper's `ConfinedArgv`.
 *
 * Not `.strict()`: unknown fields are dropped so a helper that appends one
 * keeps answering (the protocol major pins compatibility, forward tolerance
 * costs nothing here). Every field this build reads is validated.
 */
export const confinedArgvSchema: z.ZodType<ConfinedArgv> = z.object({
  argv: z.array(z.string()).min(1),
  enforcement: z.enum(['full', 'partial']),
  denialSignatures: z.array(z.string()),
  runnerFailureRules: z.array(runnerFailureRuleSchema),
})
