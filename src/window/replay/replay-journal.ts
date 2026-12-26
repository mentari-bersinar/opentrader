/*
 * Bar Replay journal: each replay trade saved as it happens, so the practice can be looked back on. A trade runs from
 * the position opening to it being flat again (partial closes and a reversal's first half belong to it). In
 * `<folder>/<trade id>/`:
 *   - trade.json: the symbol, side, quantity, the entry (replay time, average price, stop loss and take profit then),
 *     the risk to that stop loss, the account then; at the exit, the exit (time, average price, what closed it), the
 *     net profit, the commission, the result in R (net profit / risk) and the best and worst the position was worth
 *     while open (run-up, drawdown), in cash and in R. Written at the entry ("open"), again at the
 *     exit ("closed");
 *   - entry.png: the chart with its trading lines when the position opened; exit.png: the chart framed from the entry
 *     to the exit with the trade drawn on it (the replay may have run past the exit by the time it is seen).
 * Off by default (Replay settings > Journal). The folder is made when missing; nothing asks while the replay plays.
 * Reading it (tags, notes, statistics) is left to a viewer of the folder.
 */
import { commands } from "../../bindings";
import { persisted } from "../../data/persisted";
import { replayBroker } from "../../data/trading/replay-broker";
import type { ReplayAccount } from "../../data/trading/replay-account";
import { paneSnapshotPng, type TradeView } from "../chart/layout-snapshot";

export type JournalPrefs = { enabled: boolean; folder: string };

export const [journalPrefs, setJournalPrefs] = persisted<JournalPrefs>("ot:replay-journal", {
  parse: (raw) => {
    const v = JSON.parse(raw) as Partial<JournalPrefs> | null;
    return { enabled: v?.enabled === true, folder: typeof v?.folder === "string" ? v.folder : "" };
  },
  default: { enabled: false, folder: "" },
  sync: true,
});

let defaultFolder: Promise<string | null> | null = null;
/** The folder the journal writes to: the one set, else trading/replay-journal in the home folder. */
export function journalFolder(): Promise<string | null> {
  const set = journalPrefs().folder;
  if (set) return Promise.resolve(set);
  defaultFolder ??= commands.journalDefaultFolder().catch(() => null);
  return defaultFolder;
}

/** A trade being followed: its folder and the record written at the entry. */
type Open = { sub: string; closedBefore: number; entrySec: number; record: Record<string, unknown> };
const open = new Map<number, Open>();

const pad = (n: number) => String(n).padStart(2, "0");
/** UNIX seconds → "2026-12-18T14:30:00Z". */
const iso = (sec: number) => new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
/** Folder name of a trade: replay time (UTC), symbol, side, and a short tag that keeps two of the same minute apart. */
function tradeId(sec: number, symbol: string, side: string): string {
  const d = new Date(sec * 1000);
  const when = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}_${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
  const sym = (symbol.split(":").pop() || symbol).replace(/[^A-Za-z0-9._-]/g, "_");
  return `${when}_${sym}_${side}_${Date.now().toString(36).slice(-4)}`;
}

const round = (v: number, d = 10) => Number(v.toFixed(d));

/** The chart's picture after the trading lines have been drawn for the new state. */
async function picture(paneId: number, view?: TradeView): Promise<string | null> {
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const png = await paneSnapshotPng(paneId, view);
  if (!png) return null;
  const bytes = new Uint8Array(await png.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Write the files of one trade, in order (one queue: an exit never overtakes its entry). */
let queue: Promise<void> = Promise.resolve();
function write(sub: string, files: (() => Promise<[name: string, contents: string | null, base64: boolean]>)[]) {
  queue = queue.then(async () => {
    const dir = await journalFolder();
    if (!dir) return;
    for (const f of files) {
      try {
        const [name, contents, base64] = await f();
        if (contents === null) continue;
        const r = await commands.journalWrite(dir, sub, name, contents, base64);
        if (r.status === "error") console.warn("[replay-journal]", r.error);
      } catch (e) {
        console.warn("[replay-journal]", e);
      }
    }
  });
}

const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";

function entered(paneId: number, acc: ReplayAccount) {
  const pos = acc.position();
  if (!pos) return;
  const s = acc.settings;
  const sl = pos.stopLoss ?? pos.exitLevels?.find((l) => l.stopLoss !== null)?.stopLoss ?? null;
  const tp = pos.takeProfit ?? pos.exitLevels?.find((l) => l.takeProfit !== null)?.takeProfit ?? null;
  const risk = sl !== null ? Math.abs(pos.avgPrice - sl) * pos.qty * acc.sym.pointValue : null;
  const sub = tradeId(acc.lastTime, acc.symbol, pos.side);
  const record: Record<string, unknown> = {
    version: 1,
    status: "open",
    symbol: acc.symbol,
    side: pos.side,
    qty: pos.qty,
    entryTime: iso(acc.lastTime),
    entryPrice: round(pos.avgPrice),
    stopLoss: sl !== null ? round(sl) : null,
    takeProfit: tp !== null ? round(tp) : null,
    risk: risk !== null ? round(risk, 2) : null,
    currency: acc.currency,
    equityAtEntry: round(acc.equityNow, 2),
    account: {
      initialCapital: s.initialCapital,
      leverage: s.leverage,
      spreadTicks: s.spreadTicks,
      maxRiskPerTrade: s.rules.maxRiskPerTrade,
      practice: s.practice || null,
    },
    practisedAt: new Date().toISOString(),
  };
  open.set(paneId, { sub, closedBefore: acc.closedTrades.length, entrySec: acc.lastTime, record });
  write(sub, [async () => ["entry.png", await picture(paneId), true], async () => ["trade.json", json(record), false]]);
}

function exited(paneId: number, acc: ReplayAccount, o: Open) {
  const trades = acc.closedTrades.slice(o.closedBefore);
  open.delete(paneId);
  if (!trades.length) return;
  const qty = trades.reduce((a, t) => a + t.qty, 0);
  const exitPrice = trades.reduce((a, t) => a + t.exit.price * t.qty, 0) / qty;
  const profit = trades.reduce((a, t) => a + t.profit, 0);
  const commission = trades.reduce((a, t) => a + t.commission, 0);
  const last = trades[trades.length - 1];
  const risk = o.record.risk as number | null;
  const runUp = trades.reduce((a, t) => a + t.runUp, 0);
  const drawdown = trades.reduce((a, t) => a + t.drawdown, 0);
  const record = {
    ...o.record,
    status: "closed",
    exitTime: iso(last.exit.time / 1000),
    exitPrice: round(exitPrice),
    exitReason: last.exit.signal,
    netProfit: round(profit, 2),
    commission: round(commission, 2),
    r: risk && risk > 0 ? round(profit / risk, 2) : null,
    // Best and worst the position was worth while open (its parts closed apart add up), and both in R: a loss that
    // first ran +1R, or a win that sat at -0.9R, is a lesson the net profit hides.
    maxRunUp: round(runUp, 2),
    maxDrawdown: round(drawdown, 2),
    runUpR: risk && risk > 0 ? round(runUp / risk, 2) : null,
    drawdownR: risk && risk > 0 ? round(drawdown / risk, 2) : null,
    exitFills: trades.length,
  };
  const view: TradeView = {
    side: o.record.side as "buy" | "sell",
    entryTime: o.entrySec,
    exitTime: last.exit.time / 1000,
    entryPrice: o.record.entryPrice as number,
    exitPrice: record.exitPrice,
    stopLoss: o.record.stopLoss as number | null,
    takeProfit: o.record.takeProfit as number | null,
  };
  write(o.sub, [async () => ["exit.png", await picture(paneId, view), true], async () => ["trade.json", json(record), false]]);
}

/** Follow the replay accounts (called once by the app). */
export function startReplayJournal(): () => void {
  return replayBroker.watchAccounts(followAccount);
}

/** One change of a chart's account: a trade opened, closed or reversed is written down. */
export function followAccount(paneId: number, acc: ReplayAccount, why: "trade" | "rebuilt") {
  {
    const o = open.get(paneId);
    if (why === "rebuilt") {
      // The same orders again: what was open stays followed, nothing is written twice.
      if (o && !acc.position()) open.delete(paneId);
      return;
    }
    if (!journalPrefs().enabled) {
      open.delete(paneId);
      return;
    }
    const pos = acc.position();
    // Flat again, or reversed (the side changed): the trade followed is over.
    if (o && (!pos || pos.side !== o.record.side)) exited(paneId, acc, o);
    if (pos && !open.has(paneId)) entered(paneId, acc);
  }
}

/** The writes queued so far are done (tests). */
export const journalIdle = () => queue;
