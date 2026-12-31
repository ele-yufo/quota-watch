import type { LatestSnapshot } from "@/lib/types";
import { amount, remaining, unit } from "@/lib/quota";
import { Digits } from "./Digits";

export function Balance({
  window: w,
  value = remaining(w),
  spent = !(value > 0),
}: {
  window: LatestSnapshot;
  value?: number;
  /** Nothing left, or too little to do anything with. */
  spent?: boolean;
}) {
  const currency = w.unit === "cny" ? "¥" : w.unit === "usd" ? "$" : null;
  return (
    <span className="balance" data-level={spent ? "low" : undefined}>
      {currency && <small className="currency">{currency}</small>}
      <Digits text={amount(w, value)} />
      {!currency && (
        <small className={w.unit === "percent" ? "percent" : undefined}>{unit(w)}</small>
      )}
    </span>
  );
}
