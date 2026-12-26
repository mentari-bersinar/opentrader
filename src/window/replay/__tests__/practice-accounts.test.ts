import { beforeEach, describe, expect, it, vi } from "vitest";

const writes: { sub: string; name: string; contents: string }[] = [];
vi.mock("../../../bindings", () => ({
  commands: {
    journalDefaultFolder: async () => "/home/u/trading/replay-journal",
    journalWrite: async (dir: string, sub: string, name: string, contents: string) => {
      writes.push({ sub, name, contents });
      return { status: "ok", data: `${dir}/${sub}/${name}` };
    },
  },
}));
vi.mock("../../chart/layout-snapshot", () => ({ paneSnapshotPng: async () => null }));
vi.mock("../../../data/trading/replay-broker", () => ({ replayBroker: { watchAccounts: () => () => {}, setSessionSettings: () => {} } }));
vi.mock("../../../data/kv", () => ({ getItem: () => null, setItem: () => {}, onExternalChange: () => {} }));

import {
  activePractice,
  balanceOf,
  createPractice,
  deletePractice,
  followPractice,
  practiceAccounts,
  practiceIdle,
  sessionSettings,
} from "../practice-accounts";
import { DEFAULT_REPLAY_SETTINGS, ReplayAccount, type ReplaySettings } from "../../../data/trading/replay-account";
import { DEFAULT_SYMBOL, type Bar } from "../../../backtester/types";
import type { OrderRequest } from "../../../data/trading/types";

const T0 = 1_777_903_200; // Monday 04/05/2026 14:00 UTC
const bar = (i: number, c: number): Bar => ({ time: T0 + i * 3600, open: c, high: c, low: c, close: c, volume: 1 });
const FX = { ...DEFAULT_SYMBOL, mintick: 0.00001, qtyStep: 1000, pointValue: 1, timezone: "America/New_York" };
const req = (p: Partial<OrderRequest>): OrderRequest => ({
  symbol: "mt5-local:EURUSD", side: "buy", type: "market", qty: 100_000, limitPrice: null, stopPrice: null, takeProfit: null, stopLoss: null, ...p,
});
const session = (s: ReplaySettings) => new ReplayAccount("mt5-local:EURUSD", FX, s, s.currency, bar(0, 1.1));
/** A buy of 100,000 closed `pips` later: 10 per pip. Its stop loss 30 pips away fits the daily loss limit (an order
 *  without one risks it all and is refused). */
function trade(acc: ReplayAccount, pips: number, at = 1) {
  acc.place(req({ stopLoss: 1.097 }));
  followPractice(1, acc, "trade");
  acc.update(bar(at, 1.1 + pips / 10_000));
  acc.closePosition();
  followPractice(1, acc, "trade");
}

describe("practice accounts", () => {
  beforeEach(() => {
    for (const a of practiceAccounts()) deletePractice(a.id);
    writes.length = 0;
  });

  it("starts each session at the balance, with the prop limits as risk rules", async () => {
    const a = createPractice("Challenge 10k", 10_000, "USD", { target: 8, dailyLoss: 5, maxLoss: 10 });
    const s = sessionSettings(DEFAULT_REPLAY_SETTINGS);
    expect(s).toMatchObject({ practice: a.id, initialCapital: 10_000, currency: "USD" });
    expect(s.rules).toMatchObject({ dailyLossLimit: 500, maxDrawdown: 1000 });

    const acc = session(s);
    trade(acc, 20);
    expect(practiceAccounts()[0].ledger).toEqual([expect.objectContaining({ net: 200, symbol: "mt5-local:EURUSD", time: T0 + 3600 })]);
    // The same orders built again (a saved replay continued) count nothing twice.
    followPractice(1, acc, "rebuilt");
    followPractice(1, acc, "trade");
    expect(balanceOf(practiceAccounts()[0])).toBe(10_200);

    // The next session: the balance carried, the room above the maximum loss grown with it.
    const next = sessionSettings(DEFAULT_REPLAY_SETTINGS);
    expect(next.initialCapital).toBe(10_200);
    expect(next.rules.maxDrawdown).toBe(1200);

    await practiceIdle();
    const file = writes[writes.length - 1];
    expect(file).toMatchObject({ sub: "_practice", name: "accounts.json" });
    expect(JSON.parse(file.contents).accounts[0].ledger).toHaveLength(1);
  });

  it("waits for a position closed in parts to be flat", () => {
    createPractice("A", 10_000, "USD", { target: 0, dailyLoss: 0, maxLoss: 0 });
    const acc = session(sessionSettings(DEFAULT_REPLAY_SETTINGS));
    acc.place(req({}));
    acc.update(bar(1, 1.101));
    acc.closePosition(50_000);
    followPractice(1, acc, "trade");
    expect(practiceAccounts()[0].ledger).toHaveLength(0);
    acc.update(bar(2, 1.102));
    acc.closePosition();
    followPractice(1, acc, "trade");
    expect(practiceAccounts()[0].ledger.map((e) => e.net)).toEqual([150]);
  });

  it("passes at the target and fails at the daily loss limit, then takes no more trades", () => {
    createPractice("Pass", 10_000, "USD", { target: 8, dailyLoss: 5, maxLoss: 10 });
    trade(session(sessionSettings(DEFAULT_REPLAY_SETTINGS)), 90);
    expect(practiceAccounts()[0].ended).toMatchObject({ status: "passed", reason: "Profit target" });
    expect(activePractice()).toBeNull();
    // No account chosen: the session is a plain one.
    expect(sessionSettings(DEFAULT_REPLAY_SETTINGS).practice).toBe("");

    const fail = createPractice("Fail", 10_000, "USD", { target: 8, dailyLoss: 5, maxLoss: 10 });
    const acc = session(sessionSettings(DEFAULT_REPLAY_SETTINGS));
    acc.place(req({ stopLoss: 1.097 }));
    followPractice(1, acc, "trade");
    // A gap through the stop loss: -60 pips = -600, past the 500 of the day; the replay account stops the trading.
    acc.update(bar(1, 1.094));
    followPractice(1, acc, "trade");
    const f = practiceAccounts().find((x) => x.id === fail.id)!;
    expect(f.ended).toMatchObject({ status: "failed", reason: "Daily loss limit" });
    expect(balanceOf(f)).toBe(9400);
    const n = f.ledger.length;
    trade(acc, 10, 2);
    expect(practiceAccounts().find((x) => x.id === fail.id)!.ledger).toHaveLength(n);
  });
});
