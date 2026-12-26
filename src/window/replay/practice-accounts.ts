/*
 * Practice accounts of Bar Replay: a balance that carries from one replay session to the next, so progress is measured
 * over weeks of practice instead of restarting at the initial capital each time. Each account has its starting capital
 * and, as a prop firm challenge has, a profit target, a daily loss limit and a maximum loss (percent of the starting
 * capital, 0 off):
 *   - a session that trades while an account is chosen starts at the account's balance (its first order opens it), in
 *     the account's currency, with the daily loss limit and the room left above the maximum loss as its risk rules:
 *     the replay account enforces them as it does the rules set by hand (positions closed, trading stopped);
 *   - each position closed adds its net profit to the account's history;
 *   - the account has passed when its balance reaches the target with no position open, failed when a loss limit
 *     stopped the session's trading or the balance fell to the maximum loss; either way it ends and takes no more trades.
 * The accounts are also written to _practice/accounts.json in the journal's folder, for the viewer of the journal.
 * A day's loss is counted within a session: two sessions replaying the same day each have the whole limit.
 */
import { commands } from "../../bindings";
import { persisted } from "../../data/persisted";
import { replayBroker } from "../../data/trading/replay-broker";
import type { ReplayAccount, ReplaySettings } from "../../data/trading/replay-account";
import { journalFolder } from "./replay-journal";

export type PracticeRules = { target: number; dailyLoss: number; maxLoss: number };
/** One position closed: its exit (replay time, UNIX seconds), when it was practised and its net profit. */
export type PracticeEntry = { time: number; at: string; symbol: string; net: number };
export type PracticeEnd = { status: "passed" | "failed" | "closed"; reason: string; at: string };
export type PracticeAccount = {
  id: string;
  name: string;
  capital: number;
  currency: string;
  rules: PracticeRules;
  created: string;
  ended: PracticeEnd | null;
  ledger: PracticeEntry[];
};
type Store = { active: string; accounts: PracticeAccount[] };

/** The usual terms of a two-step prop challenge's first step. */
export const PROP_RULES: PracticeRules = { target: 8, dailyLoss: 5, maxLoss: 10 };

const num = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);

function parseAccount(v: Partial<PracticeAccount> | null): PracticeAccount | null {
  if (!v || typeof v.id !== "string" || !(num(v.capital) > 0)) return null;
  const r = (v.rules ?? {}) as Partial<PracticeRules>;
  const e = v.ended as Partial<PracticeEnd> | null | undefined;
  return {
    id: v.id,
    name: typeof v.name === "string" && v.name ? v.name : v.id,
    capital: num(v.capital),
    currency: typeof v.currency === "string" && v.currency ? v.currency : "USD",
    rules: { target: Math.max(0, num(r.target)), dailyLoss: Math.max(0, num(r.dailyLoss)), maxLoss: Math.max(0, num(r.maxLoss)) },
    created: typeof v.created === "string" ? v.created : "",
    ended:
      e && (e.status === "passed" || e.status === "failed" || e.status === "closed")
        ? { status: e.status, reason: typeof e.reason === "string" ? e.reason : "", at: typeof e.at === "string" ? e.at : "" }
        : null,
    ledger: Array.isArray(v.ledger)
      ? v.ledger
          .filter((x) => x && Number.isFinite(x.net) && Number.isFinite(x.time))
          .map((x) => ({ time: x.time, at: String(x.at ?? ""), symbol: String(x.symbol ?? ""), net: x.net }))
      : [],
  };
}

const [store, setStoreRaw] = persisted<Store>("ot:replay-practice", {
  parse: (raw) => {
    const v = JSON.parse(raw) as Partial<Store> | null;
    const accounts = Array.isArray(v?.accounts) ? v.accounts.map((a) => parseAccount(a)).filter((a): a is PracticeAccount => a !== null) : [];
    const active = typeof v?.active === "string" && accounts.some((a) => a.id === v.active) ? v.active : "";
    return { active, accounts };
  },
  default: { active: "", accounts: [] },
  sync: true,
});

/** Saved, and written for the journal's viewer (one write at a time, the last state wins). */
let writing: Promise<void> = Promise.resolve();
function setStore(next: Store) {
  setStoreRaw(next);
  writing = writing.then(async () => {
    const dir = await journalFolder();
    if (!dir) return;
    try {
      const r = await commands.journalWrite(dir, "_practice", "accounts.json", JSON.stringify(store(), null, 2) + "\n", false);
      if (r.status === "error") console.warn("[practice-accounts]", r.error);
    } catch (e) {
      console.warn("[practice-accounts]", e);
    }
  });
}

const round2 = (v: number) => Math.round(v * 100) / 100;

export const practiceAccounts = () => store().accounts;
export const activePractice = (): PracticeAccount | null => store().accounts.find((a) => a.id === store().active) ?? null;
export const balanceOf = (a: PracticeAccount) => round2(a.capital + a.ledger.reduce((s, e) => s + e.net, 0));
/** The balance the target asks for, and the one the maximum loss stops at (null: off). */
export const goalOf = (a: PracticeAccount) => (a.rules.target > 0 ? round2(a.capital * (1 + a.rules.target / 100)) : null);
export const floorOf = (a: PracticeAccount) => (a.rules.maxLoss > 0 ? round2(a.capital * (1 - a.rules.maxLoss / 100)) : null);

function update(id: string, fn: (a: PracticeAccount) => PracticeAccount) {
  const s = store();
  setStore({ ...s, accounts: s.accounts.map((a) => (a.id === id ? fn(a) : a)) });
}

/** A new account, chosen for the next sessions. */
export function createPractice(name: string, capital: number, currency: string, rules: PracticeRules): PracticeAccount {
  const a: PracticeAccount = {
    id: `p${Date.now().toString(36)}`,
    name: name.trim() || `${capital}`,
    capital,
    currency,
    rules,
    created: new Date().toISOString(),
    ended: null,
    ledger: [],
  };
  const s = store();
  setStore({ active: a.id, accounts: [...s.accounts, a] });
  return a;
}

/** The account the next sessions trade for ("" none). An ended one is not chosen. */
export function choosePractice(id: string) {
  const a = store().accounts.find((x) => x.id === id);
  setStore({ ...store(), active: a && !a.ended ? a.id : "" });
}

/** Ended by hand: kept with its history. */
export function closePractice(id: string) {
  end(id, "closed", "Closed");
}

export function deletePractice(id: string) {
  const s = store();
  setStore({ active: s.active === id ? "" : s.active, accounts: s.accounts.filter((a) => a.id !== id) });
}

function end(id: string, status: PracticeEnd["status"], reason: string) {
  update(id, (a) => (a.ended ? a : { ...a, ended: { status, reason, at: new Date().toISOString() } }));
  if (store().active === id) setStore({ ...store(), active: "" });
}

/**
 * The settings a session starts with: those of the active account over the ones set, or the ones set when no account
 * is chosen. The limits off in the account keep the rule set by hand.
 */
export function sessionSettings(s: ReplaySettings): ReplaySettings {
  const a = activePractice();
  if (!a || a.ended) return s.practice ? { ...s, practice: "" } : s;
  const balance = balanceOf(a);
  const floor = floorOf(a);
  return {
    ...s,
    practice: a.id,
    initialCapital: balance,
    currency: a.currency,
    rules: {
      ...s.rules,
      dailyLossLimit: a.rules.dailyLoss > 0 ? round2((a.capital * a.rules.dailyLoss) / 100) : s.rules.dailyLossLimit,
      // The room left above the maximum loss: the replay's drawdown rule counts from the session's start.
      maxDrawdown: floor !== null ? Math.max(0.01, round2(balance - floor)) : s.rules.maxDrawdown,
    },
  };
}

/** Closed trades of each replay account already counted (an account built again from its orders counts none). */
const counted = new WeakMap<ReplayAccount, number>();

/** One change of a chart's replay account: positions closed are added to its practice account, limits end it. */
export function followPractice(_paneId: number, acc: ReplayAccount, why: "trade" | "rebuilt") {
  const trades = acc.closedTrades;
  if (why === "rebuilt") {
    counted.set(acc, trades.length);
    return;
  }
  const id = acc.settings.practice;
  const a = id ? store().accounts.find((x) => x.id === id) : undefined;
  if (!a || a.ended) {
    counted.set(acc, trades.length);
    return;
  }
  // A position partly closed waits until it is flat: the history has one line per position.
  const from = counted.get(acc) ?? 0;
  if (!acc.position() && trades.length > from) {
    const fresh = trades.slice(from);
    counted.set(acc, trades.length);
    const last = fresh[fresh.length - 1];
    const entry: PracticeEntry = {
      time: Math.round(last.exit.time / 1000),
      at: new Date().toISOString(),
      symbol: acc.symbol,
      net: round2(fresh.reduce((s, t) => s + t.profit, 0)),
    };
    update(a.id, (x) => ({ ...x, ledger: [...x.ledger, entry] }));
  }
  const now = store().accounts.find((x) => x.id === a.id)!;
  const balance = balanceOf(now);
  const floor = floorOf(now);
  const goal = goalOf(now);
  if (acc.lockedBy === "day") end(a.id, "failed", "Daily loss limit");
  else if (acc.lockedBy === "account" || (floor !== null && balance <= floor)) end(a.id, "failed", "Maximum loss");
  else if (goal !== null && balance >= goal && !acc.position()) end(a.id, "passed", "Profit target");
}

/** Called once by the app. */
export function startPracticeAccounts(): () => void {
  replayBroker.setSessionSettings(sessionSettings);
  const stop = replayBroker.watchAccounts(followPractice);
  return () => {
    stop();
    replayBroker.setSessionSettings(null);
  };
}

/** The writes queued so far are done (tests). */
export const practiceIdle = () => writing;
