
/**
 * 终端分屏纯模型：四种布局（单屏/左右双分/上下双分/四宫格）下，哪些标签
 * 进格子、每格的位置、分隔条拖拽的分数换算。全部纯函数，布局状态的
 * 持久化解析也在这里——门禁（scripts/check-terminal-split.mjs）直接驱动
 * 本文件，不依赖 DOM/React。
 *
 * 规则（维护者定）：超过格子数的标签不并入分屏，只显示已打开的前几个；
 * 新建终端用页头的主机选择器（空槽的“在此打开”同样用页头选择器）。
 */

export type TermLayout = 'single' | 'cols' | 'rows' | 'quad'

export const TERM_LAYOUTS: readonly TermLayout[] = ['single', 'cols', 'rows', 'quad']

/** 分隔条宽度（px）：占位由格子尺寸计算时统一扣掉，避免溢出容器被截断。 */
export const SPLIT_GUTTER_PX = 6

/** 第一格（左/上）占比允许的范围：再小格子里的输出就只剩几列，没有可读性。 */
export const SPLIT_MIN_FRACTION = 0.15
export const SPLIT_MAX_FRACTION = 0.85

/** 键盘调整分隔条时的步进（role=separator 的方向键）。 */
export const SPLIT_KEY_STEP = 0.02

export interface TermSplitState {
  layout: TermLayout
  /** 左右双分 = 第一列占比；四宫格 = 左列占比。 */
  col: number
  /** 上下双分 = 第一行占比；四宫格 = 上行占比。 */
  row: number
}

export const DEFAULT_SPLIT_STATE: TermSplitState = { layout: 'single', col: 0.5, row: 0.5 }

/** 每种布局的格子数。 */
export function splitSlotCount(layout: TermLayout): number {
  if (layout === 'single') return 1
  if (layout === 'quad') return 4
  return 2
}

/** 把任意值夹到合法占比；非数按对半处理（存储被手改/旧版本都不该把布局弄坏）。 */
export function clampSplitFraction(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0.5
  if (value < SPLIT_MIN_FRACTION) return SPLIT_MIN_FRACTION
  if (value > SPLIT_MAX_FRACTION) return SPLIT_MAX_FRACTION
  return value
}

/**
 * 拖拽换算：起始占比 + 指针位移/容器尺寸。trackPx<=0（还没布局好）时不动。
 * 返回值恒在合法区间内，所以拖到容器边缘不会把另一格挤没。
 */
export function splitFractionFromDrag(start: number, deltaPx: number, trackPx: number): number {
  if (!Number.isFinite(deltaPx) || !Number.isFinite(trackPx) || trackPx <= 0) return clampSplitFraction(start)
  return clampSplitFraction(clampSplitFraction(start) + deltaPx / trackPx)
}

/**
 * 布局下真正显示在格子里的标签 id（按标签打开顺序，行优先）。
 *
 * 单屏保持旧行为：只显示活动标签（没有则第一个）。分屏只纳入前 N 个——
 * 第 N+1 个以后仍留在标签条里、仍连着，只是不同时上屏（维护者定的规则）。
 */
export function paneTabIds(tabIds: readonly string[], layout: TermLayout, activeId: string | undefined): string[] {
  const first = tabIds[0]
  if (first === undefined) return []
  if (layout === 'single') {
    return [activeId !== undefined && tabIds.includes(activeId) ? activeId : first]
  }
  return tabIds.slice(0, splitSlotCount(layout))
}

/** 解析 localStorage 里的布局状态；任何形状不对都退回默认，不抛错。 */
export function parseSplitState(value: unknown): TermSplitState {
  if (typeof value !== 'object' || value === null) return { ...DEFAULT_SPLIT_STATE }
  const row = value as { layout?: unknown; col?: unknown; row?: unknown }
  const layout = TERM_LAYOUTS.includes(row.layout as TermLayout) ? row.layout as TermLayout : DEFAULT_SPLIT_STATE.layout
  return { layout, col: clampSplitFraction(row.col), row: clampSplitFraction(row.row) }
}

function fractionText(value: number): string {
  // 四位小数足够定位，且避免 0.4999999999 之类刻进 calc() 里难读。
  return String(Math.round(value * 10000) / 10000)
}

/** 一侧格子尺寸：扣掉分隔条后的可用区里占 fraction 那份。 */
function trackSize(fraction: number): string {
  return `calc((100% - ${SPLIT_GUTTER_PX}px) * ${fractionText(fraction)})`
}

/** 第二格起点：第一格尺寸 + 分隔条。 */
function trackStart(fraction: number): string {
  return `calc((100% - ${SPLIT_GUTTER_PX}px) * ${fractionText(fraction)} + ${SPLIT_GUTTER_PX}px)`
}

export interface SplitPaneRect {
  left: string
  top: string
  width: string
  height: string
}

/**
 * 第 index 格（行优先）的定位。尺寸一律用 calc 而非纯百分比：分隔条那
 * 6px 恒定扣除，最后一格不会溢出容器右边被截断（输出截断的问题根源）。
 */
export function splitPaneRect(layout: TermLayout, index: number, col: number, row: number): SplitPaneRect {
  const first = 0
  if (layout === 'single' || splitSlotCount(layout) === 1) return { left: '0', top: '0', width: '100%', height: '100%' }
  const c = clampSplitFraction(col)
  const r = clampSplitFraction(row)
  if (layout === 'cols') {
    return index === first
      ? { left: '0', top: '0', width: trackSize(c), height: '100%' }
      : { left: trackStart(c), top: '0', width: trackSize(1 - c), height: '100%' }
  }
  if (layout === 'rows') {
    return index === first
      ? { left: '0', top: '0', width: '100%', height: trackSize(r) }
      : { left: '0', top: trackStart(r), width: '100%', height: trackSize(1 - r) }
  }
  // quad：index 为行*2+列
  const inRight = index % 2 === 1
  const inBottom = index >= 2
  return {
    left: inRight ? trackStart(c) : '0',
    top: inBottom ? trackStart(r) : '0',
    width: trackSize(inRight ? 1 - c : c),
    height: trackSize(inBottom ? 1 - r : r),
  }
}

/**
 * 分隔条自身的定位（cols/rows 各一条；quad 两条全长交叉）。
 * axis 为 col 时是竖条（调 col），为 row 时是横条（调 row）。
 */
export function splitDividerRect(axis: 'col' | 'row', fraction: number): SplitPaneRect {
  const f = fractionText(clampSplitFraction(fraction))
  const start = `calc((100% - ${SPLIT_GUTTER_PX}px) * ${f})`
  return axis === 'col'
    ? { left: start, top: '0', width: `${SPLIT_GUTTER_PX}px`, height: '100%' }
    : { left: '0', top: start, width: '100%', height: `${SPLIT_GUTTER_PX}px` }
}
