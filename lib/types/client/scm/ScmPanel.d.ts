/**
 * Source control panel: commit box, changes (unstaged + untracked), staged
 * changes, stash stack, and the repository block (branch, ahead/behind, sync,
 * branches and remotes).
 *
 * All verbs go to the remote host through `scm/actions`; destructive ones
 * (discard, delete branch, drop stash, push) raise the themed confirm first,
 * and every successful write refreshes the shared status so the tree markers
 * and the change list never disagree.
 */
import { type ReactNode } from 'react';
/**
 * 折叠分区标题栏：真正的 `<button aria-expanded>` + 平级 actions。
 *
 * 原来整行是 `<div onClick>`：鼠标能折，键盘既不能聚焦也不知道当前是展开还是收起
 * （审核 S-34）。标题按钮与动作按钮必须平级 —— `IconButton` 不能嵌进 `<button>`
 * 里（交互元素嵌套既无效又会被读屏读乱），所以 `actions` 由调用方传入、渲染在
 * 按钮旁边。`.rvs-scm-head` 仍是原来的 flex 行（hover 底色/高度/内边距不动），
 * 按钮只做无边框透明的复位并占满剩余宽度，整行看上去仍是可点的标题栏。
 */
export declare function ScmSectionHead(props: {
    title: string;
    count?: string | number | undefined;
    collapsed: boolean;
    actions: ReactNode;
    onToggle: () => void;
}): ReactNode;
export declare function ScmPanel(props: {
    onOpenHistory: () => void;
    visible: boolean;
}): ReactNode;
