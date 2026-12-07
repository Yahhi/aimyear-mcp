/**
 * Every gate decision is logged (proposals/backend-redesign.md: "Each review is logged with its
 * level and outcome, so we can see which rules the user's AIs break most"). One document per
 * decision in v4/{root}/gate_log, plus one JSON line on stdout (evt: gate_decision).
 *
 * What is logged: the tool, the kind of write, the level reached, the outcome, the rules broken
 * (ids from the rules file), each level's model, latency and estimated cost, the rules version
 * and the working style. Never the words of the write: they are the person's own.
 */
import type { Firestore } from 'firebase-admin/firestore';
import type { Result } from '../envelope.js';
import type { StyleRef } from '../types.js';

export type Level = 'code' | 'jev' | 'haiku' | 'opus';
/** What one level did: settled the write, passed it up, was skipped (not configured) or failed (unreachable). */
export interface LevelStep { level: Level; did: 'settled' | 'passed_up' | 'skipped' | 'failed'; model?: string; latency_ms: number; cost_usd: number; note?: string }

export interface GateLogRecord {
  at: string;
  uid: string;
  tool: string;
  kind: string;
  /** The highest level that ran. */
  level_reached: Level;
  /** The envelope's result; for a reasoned answer (kind reasoned:*), done or unavailable. */
  outcome: Result | 'unavailable';
  /** Saved without a model's judgement because every model level was unavailable. */
  degraded: boolean;
  rules_broken: string[];
  steps: LevelStep[];
  latency_ms: number;
  cost_usd: number;
  rules_version: string;
  style: StyleRef | null;
}

export interface GateLog { record(r: GateLogRecord): Promise<void> }

export function firestoreGateLog(db: () => Firestore, root: string): GateLog {
  return {
    async record(r) {
      try {
        // Bounded: logging never holds a tool call for long.
        await Promise.race([db().collection(`${root}/gate_log`).add(r), new Promise(res => setTimeout(res, 800))]);
      } catch (e) { console.error('[gate_log] write failed', (e as Error).name); }
    },
  };
}

/** The same record as a structured log line (Cloud Logging jsonPayload.evt = gate_decision). */
export function emitGateLine(r: GateLogRecord) {
  try { console.log(JSON.stringify({ severity: 'INFO', evt: 'gate_decision', ...r })); } catch { /* never fail a call */ }
}

export class MemoryGateLog implements GateLog {
  records: GateLogRecord[] = [];
  async record(r: GateLogRecord) { this.records.push(structuredClone(r)); }
}
