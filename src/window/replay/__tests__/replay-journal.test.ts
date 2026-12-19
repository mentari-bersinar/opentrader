import { beforeEach, describe, expect, it, vi } from "vitest";

const writes: { dir: string; sub: string; name: string; contents: string; base64: boolean }[] = [];
vi.mock("../../../bindings", () => ({
  commands: {
    journalDefaultFolder: async () => "/home/u/trading/replay-journal",
    journalWrite: async (dir: string, sub: string, name: string, contents: string, base64: boolean) => {
      writes.push({ dir, sub, name, contents, base64 });
      return { status: "ok", data: `${dir}/${sub}/${name}` };
    },
  },
}));
let exitView: unknown = null;
vi.mock("../../chart/layout-snapshot", () => ({ paneSnapshotPng: async (_pane: number, view?: unknown) => (view && (exitView = view), new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" })) }));
vi.mock("../../../data/trading/replay-broker", () => ({ replayBroker: { watchAccounts: () => () => {} } }));
vi.mock("../../../data/kv", () => ({ getItem: () => null, setItem: () => {}, onExternalChange: () => {} }));

import { followAccount, journalIdle, setJournalPrefs } from "../replay-journal";
import { DEFAULT_REPLAY_SETTINGS, ReplayAccount } from "../../../data/trading/replay-account";
import { DEFAULT_REPLAY_RULES } from "../../../data/trading/replay-rules";
import { DEFAULT_SYMBOL, type Bar } from "../../../backtester/types";
import type { OrderRequest } from "../../../data/trading/types";

(globalThis as { requestAnimationFrame?: (f: () => void) => void }).requestAnimationFrame = (f) => setTimeout(f, 0);

const T0 = 1_777_903_200; // Monday 04/05/2026 14:00 UTC
const bar = (i: number, c: number): Bar => ({ time: T0 + i * 3600, open: c, high: c, low: c, close: c, volume: 1 });
const FX = { ...DEFAULT_SYMBOL, mintick: 0.00001, qtyStep: 1000, pointValue: 1, timezone: "America/New_York" };
const req = (p: Partial<OrderRequest>): OrderRequest => ({
  symbol: "mt5-local:EURUSD.FN", side: "buy", type: "market", qty: 100_000, limitPrice: null, stopPrice: null, takeProfit: null, stopLoss: null, ...p,
});
const account = (maxRisk = 100) =>
  new ReplayAccount("mt5-local:EURUSD.FN", FX, { ...DEFAULT_REPLAY_SETTINGS, initialCapital: 10_000, rules: { ...DEFAULT_REPLAY_RULES, maxRiskPerTrade: maxRisk } }, "USD", bar(0, 1.1));

const files = (name: string) => writes.filter((w) => w.name === name);
const record = () => { const f = files("trade.json"); return JSON.parse(f[f.length - 1].contents); };

describe("replay journal", () => {
  beforeEach(() => {
    writes.length = 0;
    setJournalPrefs({ enabled: true, folder: "" });
  });

  it("writes the entry, then the exit with the result in R", async () => {
    const a = account();
    a.place(req({ stopLoss: 1.099, takeProfit: 1.102 }));
    followAccount(1, a, "trade");
    await journalIdle();
    expect(files("entry.png")).toHaveLength(1);
    const e = record();
    expect(e).toMatchObject({ status: "open", side: "buy", qty: 100_000, entryPrice: 1.1, stopLoss: 1.099, takeProfit: 1.102, risk: 100, entryTime: "2026-05-04T14:00:00Z" });
    expect(files("entry.png")[0]).toMatchObject({ dir: "/home/u/trading/replay-journal", base64: true });
    expect(files("entry.png")[0].sub).toMatch(/^2026-05-04_1400_EURUSD\.FN_buy_[a-z0-9]+$/);

    a.update({ time: T0 + 3600, open: 1.1, high: 1.1025, low: 1.0995, close: 1.1015, volume: 1 });
    followAccount(1, a, "trade");
    await journalIdle();
    expect(files("exit.png")).toHaveLength(1);
    expect(record()).toMatchObject({ status: "closed", exitPrice: 1.102, exitReason: "Bracket Take Profit", netProfit: 200, r: 2, exitFills: 1 });
    // The run-up counts to the fill: the take profit at 1.102 (+2R), not the high 1.1025; the low 1.0995 dipped -0.5R.
    expect(record()).toMatchObject({ maxRunUp: 200, runUpR: 2, maxDrawdown: 50, drawdownR: 0.5 });
    expect(exitView).toMatchObject({ side: "buy", entryTime: T0, exitTime: T0 + 3600, entryPrice: 1.1, exitPrice: 1.102, stopLoss: 1.099, takeProfit: 1.102 });
    expect(new Set(writes.map((w) => w.sub)).size).toBe(1);
  });

  it("keeps a partial close in the same trade and starts a new one after a reversal", async () => {
    const a = account(0);
    a.place(req({}));
    followAccount(4, a, "trade");
    a.update(bar(1, 1.1005));
    a.closePosition(50_000);
    followAccount(4, a, "trade");
    await journalIdle();
    expect(files("exit.png")).toHaveLength(0);
    // Sell 150,000: the 50,000 left closes, 100,000 short opens.
    a.place(req({ side: "sell", qty: 150_000 }));
    followAccount(4, a, "trade");
    await journalIdle();
    const closed = JSON.parse(files("trade.json").find((w) => JSON.parse(w.contents).status === "closed")!.contents);
    expect(closed).toMatchObject({ side: "buy", netProfit: 50, qty: 100_000 });
    expect(closed.exitFills).toBeGreaterThan(1);
    expect(record()).toMatchObject({ status: "open", side: "sell", qty: 100_000, stopLoss: null, risk: null });
    expect(new Set(writes.map((w) => w.sub)).size).toBe(2);
  });

  it("writes nothing when off, or when the account is only rebuilt", async () => {
    setJournalPrefs({ enabled: false, folder: "" });
    const a = account(0);
    a.place(req({}));
    followAccount(2, a, "trade");
    await journalIdle();
    expect(writes).toHaveLength(0);
    setJournalPrefs({ enabled: true, folder: "/data/j" });
    followAccount(3, a, "rebuilt");
    await journalIdle();
    expect(writes).toHaveLength(0);
    followAccount(3, a, "trade");
    await journalIdle();
    expect(files("trade.json")[0].dir).toBe("/data/j");
  });
});
