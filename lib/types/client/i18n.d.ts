/**
 * Minimal bilingual copy (zh default, en fallback). P0 keeps its own tiny
 * dictionary instead of the locale service; keys are added with each view.
 */
/**
 * Keys reached through a LOOKUP rather than a literal translator call.
 *
 * The status chip picks its label from a table and the hunk toast picks one of
 * three by action, so a source scan cannot see them — `.spike/i18n-check.mjs`
 * would report them as orphans and invite someone to delete live copy. Listing
 * them here keeps the check meaningful in both directions: every entry must
 * exist in both dictionaries, and nothing else may be unreferenced.
 */
export declare const DYNAMIC_KEYS: readonly ["common.loading", "editor.saving", "editor.unsaved", "editor.saved", "scm.hunkStaged", "scm.hunkUnstaged", "scm.hunkReverted", "history.details", "history.content", "history.diff", "downloads.running", "downloads.indeterminate", "downloads.sizeUnknown", "downloads.handedOff", "term.disconnected", "term.closed", "term.copy", "term.paste", "term.selectAll", "connection.ok", "connection.error", "connection.idle", "connection.actionFailed", "doctor.state.ok", "doctor.state.missing", "doctor.state.unknown", "doctor.item.os", "doctor.item.libc", "doctor.item.git", "doctor.item.rg", "doctor.item.tar", "doctor.item.setsid", "doctor.item.disk", "doctor.item.nproc", "doctor.item.memory", "doctor.item.helpers", "doctor.item.sshd", "editor.crumbRoot", "editor.crumbLabel", "editor.crumbUp", "editor.crumbEmpty", "outline.kind.class", "outline.kind.interface", "outline.kind.struct", "outline.kind.enum", "outline.kind.trait", "outline.kind.impl", "outline.kind.namespace", "outline.kind.module", "outline.kind.function", "outline.kind.method", "outline.kind.constructor", "outline.kind.field", "outline.kind.variable", "outline.kind.type", "outline.kind.macro", "preview.officeUnavailableTitle", "preview.unavailableTitle", "preview.officeUnavailableHint", "preview.unavailableHint", "editor.imageHint", "editor.imageFitHint", "editor.imageFailedHint", "editor.imageTooLargeTitle", "editor.imageTooLargeHint", "changes.diffTruncated", "changes.diffOversized", "changes.diffBinary", "changes.diffMissing", "changes.diffEmpty", "changes.diffDirty", "changes.turnStatsOnly", "changes.turnUnavailable", "changes.turnStaleFallback", "changes.applyContextMoved", "changes.applyPathMissing", "changes.applyPermission", "changes.applyOwnership", "changes.applyCorrupt", "changes.applyOther", "cat.system", "cat.tools", "cat.user", "cat.inject", "cat.skill", "cat.assistant", "cat.tool", "fleet.pulse.mode.continuable", "fleet.pulse.mode.external", "fleet.pulse.mode.one-shot", "fleet.pulse.mode.unknown", "files.sortServer", "files.sortNameAsc", "files.sortNameDesc", "files.sortMtimeDesc", "files.sortMtimeAsc", "files.sortSizeDesc", "files.sortSizeAsc", "changes.revertFileTextSession", "changes.revertFileTextTurn"];
export type Lang = 'zh' | 'en';
export declare function detectLang(): Lang;
export declare function makeT(lang: Lang): (key: string) => string;
/**
 * Translate one key, falling back to inline copy when the dictionary lacks it.
 *
 * The ported workbench panels (MIT, same author) call their copy through this
 * shape: every label carries its Chinese fallback at the call site, so a host
 * that never got the newest dictionary still renders words instead of a raw key
 * like `fleet.comms.detail.filter`. `makeT` answers the key itself for a miss,
 * which is exactly the signal this wrapper turns into the fallback.
 *
 * @param t - translator, possibly absent (a panel rendered without a shell).
 * @param key - dictionary key.
 * @param fallback - copy to use when the dictionary has no entry.
 * @returns the translated string, the fallback, or the key when both are absent.
 */
export declare function tOr(t: ((key: string) => string) | undefined, key: string, fallback: string): string;
