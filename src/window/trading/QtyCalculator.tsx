/*
 * Quantity pill of the chart's Buy / Sell buttons (one-click trading on):
 * the quantity of the next orders, abbreviated ("1K"); a click opens the
 * quantity calculator under it (reference app): a "Quantity" field, then
 * − / + by the step, +1 +5 +25 +100 +500 +1000, Clear and Default (the
 * minimum). Enter or Escape closes it.
 */
import { For, Show, createSignal, onMount } from "solid-js";
import { Tooltip } from "../../components/Tooltip";
import { setTicketQty, ticketQty } from "../../data/trading/trading-ui";
import { Popup } from "./TicketMenus";
import { IconSvg } from "../../components/Icon";

const STEP = 1;
const MIN = 1;
const ADDS = [1, 5, 25, 100, 500, 1000];

/** 1234 → "1.23K", 2000000 → "2M". */
export function abbreviatedQty(n: number): string {
  const units: [number, string][] = [[1e9, "B"], [1e6, "M"], [1e3, "K"]];
  for (const [v, s] of units) if (Math.abs(n) >= v) return `${Number((n / v).toFixed(2))}${s}`;
  return String(Number(n.toFixed(8)));
}

const MinusIcon = () => (
  <IconSvg name="ui-minus-18-b" />
);
const PlusIcon = () => (
  <IconSvg name="ui-plus-18-b" />
);
const ClearIcon = () => (
  <IconSvg name="ui-backspace-18" />
);
const DefaultIcon = () => (
  <IconSvg name="ui-reset-18" />
);

export function QtyPill() {
  const [open, setOpen] = createSignal(false);
  let pill!: HTMLButtonElement;
  return (
    <>
      <Tooltip text="Amount" side="bottom">
        <button type="button" ref={pill} class="ot-trd-buysell__qty" classList={{ "is-active": open() }} data-name="qtyEl" onClick={() => setOpen(!open())}>
          {open() ? String(ticketQty()) : abbreviatedQty(ticketQty())}
        </button>
      </Tooltip>
      <Show when={open()}>
        <QtyCalculator anchor={pill} value={ticketQty} onChange={setTicketQty} onClose={() => setOpen(false)} />
      </Show>
    </>
  );
}

/** The calculator popup under `anchor`, editing `value`: `step` and `min` the instrument's (1 by default, crypto
 *  0.01); `onDefault` replaces Default's minimum (the project order: back to the max risk per trade, `note`). */
export function QtyCalculator(props: {
  anchor: HTMLElement;
  value: () => number;
  onChange: (n: number) => void;
  onClose: () => void;
  step?: number;
  min?: number;
  onDefault?: () => void;
  note?: () => string | null;
}) {
  const step = () => props.step ?? STEP;
  const min = () => props.min ?? MIN;
  const clean = (n: number) => String(Number(n.toFixed(10)));
  const [text, setText] = createSignal(clean(props.value()));
  let input!: HTMLInputElement;
  onMount(() => {
    input.focus();
    input.selectionStart = input.value.length;
  });
  const set = (n: number) => {
    const v = Number(Math.max(min(), Math.round(n / step()) * step()).toFixed(10));
    setText(clean(v));
    props.onChange(v);
  };
  const add = (n: number) => set(props.value() + n);
  return (
    <Popup anchor={props.anchor} onClose={props.onClose} class="trd-qty-calc" label="Quantity">
      <div
        class="trd-qty-calc__body"
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            props.onClose();
          }
        }}
      >
        <label class="trd-tk-label" for="calculator-input">Quantity</label>
        <Show when={props.note?.()}>{(n) => <div class="trd-qty-calc__note">{n()}</div>}</Show>
        <input
          ref={input}
          id="calculator-input"
          class="trd-tk-input trd-qty-calc__input"
          inputmode="decimal"
          value={text()}
          onInput={(e) => {
            setText(e.currentTarget.value);
            const n = Number(e.currentTarget.value);
            if (Number.isFinite(n) && n >= min()) props.onChange(n);
          }}
        />
        <div class="trd-qty-calc__grid">
          <button type="button" class="trd-qty-calc__btn is-op" data-name="qtyButtonCalculator--1" aria-label="Decrease" onClick={() => add(-step())}><MinusIcon /></button>
          <button type="button" class="trd-qty-calc__btn is-op" data-name="qtyButtonCalculator-1" aria-label="Increase" onClick={() => add(step())}><PlusIcon /></button>
          <For each={ADDS}>
            {(n) => (
              <button type="button" class="trd-qty-calc__btn" data-name={`qtyButtonCalculator-${n}`} onClick={() => add(n)}>
                {n}
              </button>
            )}
          </For>
          <button type="button" class="trd-qty-calc__btn" data-name="qtyButtonCalculator-clear" aria-label="Clear" onClick={() => { setText(""); input.focus(); }}><ClearIcon /></button>
          <button type="button" class="trd-qty-calc__btn" data-name="qtyButtonCalculator-default" aria-label="Default" onClick={() => {
            if (!props.onDefault) return set(min());
            props.onDefault();
            setText(clean(props.value()));
          }}><DefaultIcon /></button>
        </div>
      </div>
    </Popup>
  );
}
