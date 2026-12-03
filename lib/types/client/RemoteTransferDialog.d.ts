/**
 * "Send to host…" dialog: pick a destination host, then a destination folder.
 *
 * Two steps in one dialog because they answer one question together ("where does
 * this go"): a separate host picker followed by a directory picker would let the
 * user land on a folder whose host they can no longer see. The header keeps the
 * chosen host visible in step 2 for exactly that reason.
 *
 * Directory browsing goes through `api.fileOp.list` on the CHOSEN host, so the
 * tree shown is the one the transfer will actually write into — never the source
 * host's.
 */
import { type ReactNode } from 'react';
import type { RemoteHostSummary } from '../protocol.ts';
export interface TransferTarget {
    alias: string;
    /** Absolute destination directory on `alias`. */
    path: string;
}
export declare function RemoteTransferDialog(props: {
    t: (k: string) => string;
    open: boolean;
    hosts: RemoteHostSummary[];
    /** Host the selection lives on: never offered as a destination. */
    sourceAlias: string;
    /** What is being sent, for the sentence at the top. */
    selectionLabel: string;
    onPick: (target: TransferTarget) => void;
    onCancel: () => void;
}): ReactNode;
