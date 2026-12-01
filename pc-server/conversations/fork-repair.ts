// conversations/fork-repair.ts — Repair node primary-key theft caused by a legacy fork bug.
//
// Bug (fixed in handlers/conversations.ts fork route): fork reused source node IDs when cloning,
// and since pc_message_node.id is a global PK, persistConversation(fork)'s ON CONFLICT(id) DO UPDATE
// reassigned the source conversation's nodes to the fork. Reloading the source showed missing prefix/all
// messages; deleting the fork cascade-deleted those rows permanently.
//
// Repair: stolen rows have identical content to the fork prefix, so copying the paired conversation's
// prefix nodes back into the victim with new IDs restores it byte-for-byte without altering the fork.
//
// Victim signature (only possible from this bug; normal deletes renumber node_index from 0):
//   - Conversation row exists with 0 nodes (forked from last message), or
//   - MIN(node_index) > 0 (forked from middle message, prefix stolen, tail remains).
// Pairing rules (legacy fork route generated "<source> Fork"/"Fork" titles; current route uses
// "(N)" numbering, but victims only come from the legacy bug):
//   - Forward: victim is source, donor title === victim title + " Fork", donor create_at >= victim
//     update_at (excludes legitimately emptied conversations).
//   - Reverse: victim is fork (re-persisted source stole rows back), donor title + " Fork" === victim
//     title, donor has enough nodes to cover the gap. Empty victim gap is unknown -> skip.
// If unpaired (renamed/deleted), log only and never guess. Only inserts missing prefix rows;
// never modifies existing victim rows; idempotent.
import type { Database } from "bun:sqlite";
import type { MessageNode } from "../foundation/types";
import { id } from "../foundation/utils";
import { reportError } from "../observability/app-errors";
import { replaceNodeFts } from "./fts";

interface ConvMeta {
  id: string;
  title: string;
  createAt: number;
  updateAt: number;
  nodeCount: number;
  minIndex: number | null;
}

interface RepairOutcome {
  repaired: number;
  skipped: number;
}

interface PassOutcome extends RepairOutcome {
  /** Skip reasons for this pass. In chained forks, an intermediate "unpaired" may resolve on the next pass,
   *  so only skips from the final pass (repaired=0) are truly unrepairable and logged by the caller. */
  skipLogs: string[];
}

function forkTitleOf(title: string): string {
  return title ? `${title} Fork` : "Fork";
}

/** Copy donor nodes with node_index in [0, prefixLength) into victim with new IDs (including FTS). */
function copyPrefixNodes(db: Database, donorId: string, victimId: string, prefixLength: number): number {
  const rows = db
    .prepare(
      "SELECT node_index, messages, select_index FROM pc_message_node WHERE conversation_id = ? AND node_index < ? ORDER BY node_index",
    )
    .all(donorId, prefixLength) as Array<{ node_index: number; messages: string; select_index: number }>;
  if (rows.length !== prefixLength) return 0;
  const insert = db.prepare(
    "INSERT INTO pc_message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, ?)",
  );
  for (const row of rows) {
    const nodeId = id();
    insert.run(nodeId, victimId, row.node_index, row.messages, row.select_index);
    let messages: MessageNode["messages"] = [];
    try {
      messages = JSON.parse(row.messages) as MessageNode["messages"];
    } catch {
      // Skip FTS if row content is corrupt; still restore the node row itself
    }
    replaceNodeFts(db, victimId, { id: nodeId, messages, selectIndex: row.select_index });
  }
  return rows.length;
}

/** Single scan-and-repair pass. In chained forks, middle nodes are both victims and donors,
 *  so repairForkNodeTheft iterates until fixed point. */
function repairForkNodeTheftOnce(db: Database): PassOutcome {
  const metas = db
    .prepare(
      `SELECT c.id, c.title, c.create_at, c.update_at,
              COUNT(n.id) AS node_count, MIN(n.node_index) AS min_index
         FROM pc_conversation c LEFT JOIN pc_message_node n ON n.conversation_id = c.id
        GROUP BY c.id`,
    )
    .all() as Array<{ id: string; title: string; create_at: number; update_at: number; node_count: number; min_index: number | null }>;
  const all: ConvMeta[] = metas.map((m) => ({
    id: m.id,
    title: m.title ?? "",
    createAt: m.create_at,
    updateAt: m.update_at,
    nodeCount: m.node_count,
    minIndex: m.min_index,
  }));
  const victims = all.filter((c) => c.nodeCount === 0 || (c.minIndex ?? 0) > 0);
  if (victims.length === 0) return { repaired: 0, skipped: 0, skipLogs: [] };

  let repaired = 0;
  let skipped = 0;
  const skipLogs: string[] = [];
  for (const victim of victims) {
    // Forward: donor = fork of victim (holds stolen prefix 0..gap-1). Empty victim gap = all donor nodes.
    const gap = victim.nodeCount === 0 ? null : (victim.minIndex ?? 0);
    const forward = all.filter(
      (d) =>
        d.id !== victim.id &&
        d.title === forkTitleOf(victim.title) &&
        d.minIndex === 0 &&
        d.createAt >= victim.updateAt &&
        (gap === null || d.nodeCount === gap),
    );
    // Reverse: victim is fork and source stole rows back. Empty fork gap is unknown -> skip.
    const backward =
      gap === null
        ? []
        : all.filter(
            (d) =>
              d.id !== victim.id &&
              forkTitleOf(d.title) === victim.title &&
              d.minIndex === 0 &&
              d.nodeCount >= gap,
          );
    const pool = forward.length > 0 ? forward : backward;
    if (pool.length === 0) {
      skipped += 1;
      skipLogs.push(`[fork-repair] Conversation ${victim.id} missing prefix (gap=${gap ?? "all"}) with no matching fork/source, skipped`);
      continue;
    }
    // Multiple candidates have identical prefix content; pick the newest (last fork stole from empty victim).
    const donor = pool.reduce((a, b) => (b.createAt > a.createAt ? b : a));
    const prefixLength = gap ?? donor.nodeCount;
    const copied = db.transaction(() => copyPrefixNodes(db, donor.id, victim.id, prefixLength))();
    if (copied === prefixLength && copied > 0) {
      repaired += 1;
      console.log(`[fork-repair] Restored ${copied} prefix nodes to conversation ${victim.id} from ${donor.id}`);
    } else {
      skipped += 1;
      skipLogs.push(`[fork-repair] Conversation ${victim.id} donor ${donor.id} prefix incomplete (expected ${prefixLength}, got ${copied}), skipped`);
    }
  }
  return { repaired, skipped, skipLogs };
}

export function repairForkNodeTheft(db: Database): RepairOutcome {
  let repaired = 0;
  // Iterate to fixed point: continue while at least 1 is repaired; bounded by victim count.
  for (let pass = 0; pass < 32; pass += 1) {
    const outcome = repairForkNodeTheftOnce(db);
    repaired += outcome.repaired;
    if (outcome.repaired === 0) {
      // Final pass: remaining skips are genuinely unrepairable
      for (const line of outcome.skipLogs) console.warn(line);
      return { repaired, skipped: outcome.skipped };
    }
  }
  // Hitting 32 passes means chained fork depth exceeded the cap without converging;
  // report a warning instead of silently returning without breaking startup.
  reportError(
    "persistence",
    "warn",
    `Fork node repair did not converge after 32 passes (repaired ${repaired}); deep chained forks may remain`,
    undefined,
    "fork_repair_pass_limit",
    { repaired, passLimit: 32 },
  );
  return { repaired, skipped: 0 };
}
