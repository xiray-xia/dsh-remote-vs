/**
 * 「这个文件我看过了」的本地标记。
 *
 * 会话改动面板原本只能看、不能收敛：一次三十个文件的重构，没有任何地方记得"这个我
 * 已经审过"，列表和游标每次都从头上开始。这里补的是**纯客户端**的审阅状态 —— 它不
 * 写远端、不进账本、不影响任何一次 `git` 调用，因此是这条路线上唯一零风险的收敛手段
 * （"接受改动"的另一半语义是真正的 `git apply --cached`，那要求基线等于索引，属于另一
 * 个决定，**不在本模块**里）。
 *
 * ## 为什么键里带计数
 *
 * 键 = 路径 + 增删行数 + 状态。会话又改了同一批行（行数随之变化）时，旧标记自然失效，
 * 文件重新变成"未审阅"——这正是想要的效果，而且不需要监听任何事件。行数完全没变的
 * 二次编辑仍会被当成"已审阅"，这是这套方案的已知盲点：它与"审阅的是哪一版"这个事实
 * 相比，代价远小于为每个文件拉一次 diff 去算指纹。
 *
 * 纯函数 + 一个带上限的表，`scripts/check-review-state.mjs` 直接驱动真实的判定。
 */

/** 面板能给的一行（`RemoteChangedFile` 的投影）。 */
export interface ReviewSubject {
  /** 远端绝对路径（唯一标识）。 */
  path: string
  added: number
  deleted: number
  status?: string
}

/** 已审阅集合：键 → 1（用对象是为了能直接 JSON 往返）。 */
export type ReviewedMap = Readonly<Record<string, 1>>

/** 一个会话最多记住这么多条（长命页面不能无限长）。 */
export const REVIEW_CAP = 1000

/**
 * 一行的审阅键。
 *
 * 计数进键里是刻意的：见文件头。`status` 也进键，因为"删掉了又加回来"和"一直在改"
 * 是两件不同的事，标签变了就该重新看一遍。
 *
 * @param file - 面板的一行。
 * @returns 稳定的键（路径里可能有任意字符，用 NUL 分隔不会与计数撞）。
 */
export function reviewKeyOf(file: ReviewSubject): string {
  return `${file.path}\u0000${file.added}\u0000${file.deleted}\u0000${file.status ?? ''}`
}

/** 这一行是否已被标为审阅。 */
export function isReviewed(file: ReviewSubject, reviewed: ReviewedMap): boolean {
  return reviewed[reviewKeyOf(file)] === 1
}

/** 已审阅的行数（只数当前列表里的，所以它永远 ≤ 列表长度）。 */
export function reviewedCount(files: readonly ReviewSubject[], reviewed: ReviewedMap): number {
  let count = 0
  for (const file of files) if (isReviewed(file, reviewed)) count += 1
  return count
}

/**
 * 从 `fromKey` 之后找第一个未审阅的行 —— 面板头部「跳到下一个未审阅」的取数。
 *
 * 顺序就是列表本身的顺序：从游标位置往**后**线性找，走到末尾回绕到开头，最多看
 * 一圈，因此不会重复、也不会越界。跳过已审阅的行是它的职责；它本身不改任何状态，
 * 也不负责打开文件（那是面板的事）。
 *
 * `fromKey` 缺失、或已经不在列表里（行被删了、文件又改了一次导致计数进键变化）时
 * 从第一行开始：起点未知只会让这一跳从头枚举，绝不会漏掉任何一行。
 *
 * 返回值与入参同一行类型（`T extends ReviewSubject`），所以面板拿回的是它自己的
 * `RemoteChangedFile`，不需要在调用处断言一次。
 *
 * @param files - 面板当前的行，数组顺序即导航顺序。
 * @param reviewed - 已审阅集合（键见 {@link reviewKeyOf}）。
 * @param fromKey - 当前游标（`reviewKeyOf` 给出的键）；空/未知表示从头开始。
 * @returns 第一个未审阅的行；空列表或全部已审阅时 `undefined`。
 */
export function nextUnreviewed<T extends ReviewSubject>(
  files: readonly T[],
  reviewed: ReviewedMap,
  fromKey?: string,
): T | undefined {
  if (files.length === 0) return undefined
  const current = fromKey === undefined || fromKey === '' ? -1 : files.findIndex(file => reviewKeyOf(file) === fromKey)
  // One past the row the cursor is on; an unknown start means "from the top".
  const start = current + 1
  for (let offset = 0; offset < files.length; offset += 1) {
    const file = files[(start + offset) % files.length]
    // The modulo index is always in bounds for a non-empty list.
    if (file === undefined) continue
    if (!isReviewed(file, reviewed)) return file
  }
  return undefined
}

/** 切换一行的标记，返回新表（输入不被修改）。 */
export function toggleReviewed(files: readonly ReviewSubject[], reviewed: ReviewedMap, file: ReviewSubject): Record<string, 1> {
  const key = reviewKeyOf(file)
  const next: Record<string, 1> = {}
  for (const [candidate, value] of Object.entries(reviewed)) next[candidate] = value
  if (next[key] === 1) delete next[key]
  else next[key] = 1
  return pruneReviewed(files, next)
}

/** 全标或全清。 */
export function setAllReviewed(files: readonly ReviewSubject[], on: boolean): Record<string, 1> {
  if (!on) return {}
  const next: Record<string, 1> = {}
  for (const file of files) {
    if (next[reviewKeyOf(file)] === 1) continue
    next[reviewKeyOf(file)] = 1
    if (Object.keys(next).length >= REVIEW_CAP) break
  }
  return next
}

/**
 * 丢掉不属于当前列表的键。
 *
 * 列表每 3 秒重建一次，一条被删掉（或计数变了）的键如果留着，下次同一路径回到列表
 * 时会被当成"已审阅"——那是凭空出现的勾。清理放在每次写入与每次加载后都做，代价是
 * O(列表长度)。
 */
export function pruneReviewed(files: readonly ReviewSubject[], reviewed: ReviewedMap): Record<string, 1> {
  const live = new Set(files.map(file => reviewKeyOf(file)))
  const next: Record<string, 1> = {}
  let kept = 0
  for (const [key, value] of Object.entries(reviewed)) {
    if (value !== 1 || !live.has(key)) continue
    next[key] = 1
    kept += 1
    if (kept >= REVIEW_CAP) break
  }
  return next
}

/**
 * 解析持久化的一串 JSON。
 *
 * 任何畸形输入都给空表而不是抛错：这份状态是"看过没看过"，读不出来最多重看一遍，
 * 不值得让面板崩掉。键必须是字符串、值必须是 1，且受 {@link REVIEW_CAP} 限制。
 *
 * @param raw - `localStorage` 里存着的那串文本（可能为 null）。
 */
export function parseReviewed(raw: string | null | undefined): Record<string, 1> {
  if (typeof raw !== 'string' || raw === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const next: Record<string, 1> = {}
  let kept = 0
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value !== 1 || key === '') continue
    next[key] = 1
    kept += 1
    if (kept >= REVIEW_CAP) break
  }
  return next
}

/** 序列化（键数量已受上限约束，所以这串不会无限长）。 */
export function serializeReviewed(reviewed: ReviewedMap): string {
  return JSON.stringify(reviewed)
}
