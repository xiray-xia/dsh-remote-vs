/**
 * 整文件撤销走哪条轴、用哪种模式。
 *
 * 累计行和「本轮」行是同一路径的两份不同事实：一个文件在 turn 1 新建并已暂存，
 * 累计行的 `revert` 是 `delete`（整文件新建的唯一反向），而 turn 2 对它的修改在
 * 本轮行上是 `patch`。编辑器信息栏的整文件撤销按钮只带着 tab 的来源
 * （`ChangeOrigin.scope` / `.turn`）；如果拿累计行的 `delete` 去配 `scope: 'turn'`，
 * `revertFileChanges` 就会 `rm` 掉整个文件，而不是回退本轮。
 *
 * 因此本轮轴**永不 delete**：模式只从本轮自己的行上取（`revertRowForScope`），
 * 且只有本轮行明确给了 `patch` 才允许。会话轴保持原样（累计行的 `patch` / `delete`）。
 *
 * 纯函数模块（不 import store —— store 反过来 import 这里，回头会成环），
 * 供 `scripts/check-revert-scope.mjs` 直接驱动。
 */
import type { RemoteChangedFile, RemoteChangesSummary } from '../../protocol.ts'

/** 撤销的作用域：会话累计（默认）或某一轮。 */
export type RevertScope = 'session' | 'turn'

/** 整文件撤销的两种执行方式（`patch` = 反向补丁；`delete` = 删除整文件）。 */
export type RevertMode = 'patch' | 'delete'

/** `origin.scope` 的归一化：除显式的 `turn` 外都按会话累计轴处理。 */
export function revertScopeOf(scope: 'session' | 'turn' | undefined): RevertScope {
  return scope === 'turn' ? 'turn' : 'session'
}

/**
 * 该作用域允许的撤销模式。
 *
 * - `turn`：只可能是 `patch`，并且只认**本轮行**给出的 `patch`。本轮行没有
 *   `revert`（整文件新建、二进制、超限等）时拒绝，绝不回退成累计行的 `delete`。
 * - `session`：照抄累计行的模式（`patch` / `delete` / 缺失）。
 */
export function resolveRevertMode(
  scope: RevertScope,
  row: Pick<RemoteChangedFile, 'revert'> | undefined,
): RevertMode | undefined {
  if (row === undefined) return undefined
  if (scope === 'turn') return row.revert === 'patch' ? 'patch' : undefined
  return row.revert
}

/** `revertRowForScope` 需要的 summary 切片：只读，不依赖 store。 */
export type RevertSummaryRows = Pick<RemoteChangesSummary, 'files' | 'turnView' | 'turns'>

/**
 * 取 `path` 在指定作用域上的那一行。
 *
 * - `session`：累计 `files`。
 * - `turn`：`turns` 里该轮（历史轮次）或 `turnView`（最新轮）的冻结行。
 *
 * 两条轴**绝不互借**：本轮行找不到就返回 `undefined`（拒绝），不会退回累计行；
 * 没有轮次号（或 summary 为空）同样返回 `undefined`。
 */
export function revertRowForScope(
  summary: RevertSummaryRows | null | undefined,
  scope: RevertScope,
  turn: number | undefined,
  path: string,
): RemoteChangedFile | undefined {
  if (summary === null || summary === undefined) return undefined
  if (scope === 'session') return summary.files.find(file => file.path === path)
  if (turn === undefined) return undefined
  const fromHistory = summary.turns?.find(entry => entry.turn === turn)
  const entry = fromHistory ?? (summary.turnView?.turn === turn ? summary.turnView : undefined)
  return entry?.files.find(file => file.path === path)
}
