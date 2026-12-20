import db from '../service/db';
import { FinalOverlayEntry, fingerprintRecord, round2 } from './aiReview';

export { applyFinalScores } from './aiReview';
export type { FinalOverlayEntry } from './aiReview';

function collItem() { return (db as any).collection('contest.aiReview.item'); }
function collRecord() { return (db as any).collection('record'); }

/**
 * Load only confirmations that are still backed by the same final submission + evaluation version.
 * No cache: score version changes immediately after rejudge.
 */
export async function loadFinalOverlay(domainId: string, tid: any): Promise<Record<string, FinalOverlayEntry>> {
    const out: Record<string, FinalOverlayEntry> = {};
    const items = await collItem().find({
        domainId, tid, state: 'analyzed', decision: { $in: ['accept', 'set-p', 'keep'] },
    }).toArray();
    for (const it of items) {
        const rdoc: any = await collRecord().findOne({ _id: it.rid });
        if (!rdoc || fingerprintRecord(rdoc) !== it.versionKey) continue;
        const finalPoints = Number(it.confirmedFinal);
        const machinePoints = Number(it.machineScore);
        if (!Number.isFinite(finalPoints) || !Number.isFinite(machinePoints)) continue;
        out[`${it.uid}/${it.pid}`] = {
            uid: it.uid, pid: it.pid, rid: it.rid, versionKey: it.versionKey,
            machinePoints, finalPoints, adjustment: round2(finalPoints - machinePoints),
            decision: it.decision, finalPPercent: it.finalPPercent,
        };
    }
    return out;
}
