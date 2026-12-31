import type { CSSProperties } from "react";

/**
 * A number whose digits roll to their new values. The places are counted from
 * the decimal point, so units stay units while the number grows or shrinks.
 */
export function Digits({ text }: { text: string }) {
  // A sign in front, as in <0.01, does not roll either.
  const point = text.search(/[^\d,]*$|\./);
  return (
    <span className="digits">
      <span className="sr-only">{text}</span>
      <span className="reel" aria-hidden="true">
        {[...text].map((c, i) =>
          c >= "0" && c <= "9" ? (
            <span key={i - point} className="digit">
              <i style={{ "--d": Number(c) } as CSSProperties} />
            </span>
          ) : (
            <span key={i - point} data-sign={c} />
          ),
        )}
      </span>
    </span>
  );
}
