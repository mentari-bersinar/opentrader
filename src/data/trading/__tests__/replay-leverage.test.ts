import { describe, expect, it } from "vitest";
import { ReplayAccount, DEFAULT_REPLAY_SETTINGS, normalizeReplaySettings, type ReplaySettings } from "../replay-account";
import { DEFAULT_SYMBOL, type Bar } from "../../../backtester/types";
import type { OrderRequest } from "../types";

const HOUR = 3600;
const T0 = 1_777_903_200;
const bar = (i: number, close: number): Bar => ({ time: T0 + i * HOUR, open: close, high: close, low: close, close, volume: 1 });

// A forex-like symbol: quantity in units, 1 unit = 1 USD per price point.
const FX = { ...DEFAULT_SYMBOL, mintick: 0.00001, qtyStep: 1000, pointValue: 1, timezone: "America/New_York" };

const req = (p: Partial<OrderRequest>): OrderRequest => ({
  symbol: "FX:EURUSD",
  side: "buy",
  type: "market",
  qty: 100_000,
  limitPrice: null,
  stopPrice: null,
  takeProfit: null,
  stopLoss: null,
  ...p,
});

const settings = (s: Partial<ReplaySettings> = {}): ReplaySettings => ({ ...DEFAULT_REPLAY_SETTINGS, initialCapital: 10_000, ...s });
const account = (s: ReplaySettings) => new ReplayAccount("FX:EURUSD", FX, s, "USD", bar(0, 1.1));

describe("ReplayAccount leverage", () => {
  it("takes an order whose margin fits the free margin and refuses one that does not", () => {
    const a = account(settings({ leverage: 100 }));
    // 1,000,000 x 1.1 / 100 = 11,000 > 10,000.
    expect(a.place(req({ qty: 1_000_000 }))).toBeNull();
    expect(a.takeEvents()).toMatchObject([{ kind: "rejected", message: "Not enough margin: 11000.00 needed, 10000.00 free (leverage 1:100)" }]);
    expect(a.place(req({ qty: 800_000 }))).not.toBeNull();
    expect(a.marginUsed).toBeCloseTo(8800, 6);
    expect(a.marginFree).toBeCloseTo(1200, 6);
  });

  it("counts the position's margin, and a reversal frees it", () => {
    const a = account(settings({ leverage: 100 }));
    a.place(req({ qty: 800_000 }));
    a.takeEvents();
    // 200,000 more needs 2,200 of the 1,200 free.
    expect(a.place(req({ qty: 200_000 }))).toBeNull();
    // A sell of 900,000 closes the long and opens 100,000 short: 1,100 on the whole equity.
    expect(a.place(req({ side: "sell", qty: 900_000 }))).not.toBeNull();
    expect(a.positionQty).toBe(-100_000);
  });

  it("always lets an order reduce the position", () => {
    const a = account(settings({ leverage: 100 }));
    a.place(req({ qty: 800_000 }));
    a.update(bar(1, 1.095));
    expect(a.place(req({ side: "sell", qty: 800_000 }))).not.toBeNull();
    expect(a.positionQty).toBe(0);
  });

  it("checks a working order when it is placed", () => {
    const a = account(settings({ leverage: 100 }));
    expect(a.place(req({ type: "limit", limitPrice: 1.09, qty: 1_000_000 }))).toBeNull();
    // 917,000 x 1.09 / 100 = 9,995.30.
    expect(a.place(req({ type: "limit", limitPrice: 1.09, qty: 917_000 }))).not.toBeNull();
  });

  it("closes the position at the stop out (50 % margin level)", () => {
    const a = account(settings({ leverage: 100 }));
    a.place(req({ qty: 800_000 }));
    a.takeEvents();
    // 4,000 lost: equity 6,000 on 8,760 of margin, 68 %.
    a.update(bar(1, 1.095));
    expect(a.positionQty).toBe(800_000);
    // 6,000 lost: equity 4,000 on 8,740, 45.8 %.
    a.update(bar(2, 1.0925));
    expect(a.positionQty).toBe(0);
    expect(a.takeEvents()).toMatchObject([
      { kind: "rejected", label: "Stop out", message: "Stop out: margin level 45.8 %, position closed" },
      { kind: "placed", side: "sell", qty: 800_000 },
      { kind: "executed", side: "sell", qty: 800_000 },
    ]);
    expect(a.report().trades[0].profit).toBeCloseTo(-6000, 6);
  });

  it("rebuilds the same stop out when the settings change", () => {
    const a = account(settings({ leverage: 100 }));
    a.place(req({ qty: 800_000 }));
    a.update(bar(1, 1.0925));
    a.update(bar(2, 1.1));
    a.applySettings(settings({ leverage: 100, commissionType: "cash_per_order", commissionValue: 1 }));
    expect(a.positionQty).toBe(0);
    expect(a.report().trades).toHaveLength(1);
    // Without leverage nothing is closed.
    a.applySettings(settings({ leverage: 0 }));
    expect(a.positionQty).toBe(800_000);
  });

  it("takes any size without leverage", () => {
    const a = account(settings());
    expect(a.marginFree).toBeNull();
    expect(a.place(req({ qty: 100_000_000 }))).not.toBeNull();
    a.update(bar(1, 1.0));
    expect(a.positionQty).toBe(100_000_000);
  });

  it("reads the leverage an older version did not save as none", () => {
    expect(normalizeReplaySettings({ initialCapital: 5000 } as ReplaySettings).leverage).toBe(0);
    expect(normalizeReplaySettings({ leverage: 0.5 } as ReplaySettings).leverage).toBe(0);
    expect(normalizeReplaySettings({ leverage: 100.4 } as ReplaySettings).leverage).toBe(100);
  });
});
