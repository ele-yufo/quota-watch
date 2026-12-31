import type { CSSProperties } from "react";
import { AlertCircle } from "lucide-react";
import type { Channel } from "@/lib/quota";
import { aside, type Runway } from "@/lib/runway";
import { css, toneOf } from "@/lib/tone";
import { Balance } from "./Balance";
import { ServiceIcon } from "./Identity";
import { Left } from "./Say";

/** Beyond this the words stand on the bar, before that in the groove ahead of it. */
const half = 0.5;

/** An account without a share: its sum, and a bar as long as that lasts. */
export function Supply({ p, run }: { p: Channel; run: Runway }) {
  const beside = run.spent ? null : aside(p);
  return (
    <>
      <span className="supply-top">
        <span className="supply-name">
          <span title={p.displayName}>{p.displayName}</span>
          {beside && (
            <small>
              {"share" in beside ? (
                <>
                  剩 <Left value={beside.share} />
                </>
              ) : (
                beside.text
              )}
            </small>
          )}
        </span>
        {p.primary ? (
          <Balance window={p.primary} spent={run.spent} />
        ) : (
          <span className="balance">—</span>
        )}
      </span>
      <span
        className="run"
        data-inside={run.reach >= half || undefined}
        style={
          {
            "--t": run.reach,
            "--tone": css(toneOf(p.providerType, run.level === "low")),
            "--own": css(toneOf(p.providerType)),
            "--from": run.back?.from,
          } as CSSProperties
        }
      >
        {run.back && run.back.from < 1 && <span className="run-back" />}
        <span className="run-fill" />
        <span className="cap">
          <ServiceIcon id={p.providerType} />
        </span>
        <span className="run-words">
          {run.text && (
            // The same words with another number do not appear anew.
            <span key={run.text.replace(/\d+/g, "")} data-level={run.level}>
              {run.issue && <AlertCircle aria-hidden="true" />}
              {run.text}
            </span>
          )}
          {run.back && <span className="run-date">{run.back.text}</span>}
        </span>
      </span>
    </>
  );
}
