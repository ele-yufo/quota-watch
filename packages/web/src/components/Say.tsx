import { percent } from "@/lib/quota";
import { stress, type Statement } from "@/lib/statement";
import { levelOf } from "@/lib/tone";

/** What is left of something, in small type. */
export function Left({ value }: { value: number }) {
  return (
    <b className="left" data-level={levelOf(value)}>
      {percent(value)}%
    </b>
  );
}

/** The sentence of a page. Only running out has a colour. */
export function Say({ said }: { said: Statement }) {
  return (
    <>
      {said.who && <span className="metal">{said.who} </span>}
      <span>
        {stress(said.what).map(({ text, level }, i) => (
          <span key={i} className="metal" data-level={level}>
            {text}
          </span>
        ))}
      </span>
    </>
  );
}

/** A line under it. Shares of the use have no level. */
export function Note({ text, plain }: { text: string; plain?: boolean }) {
  return text.split(/(（[^）]*\d:\d\d）)/).map((part, k) =>
    k % 2 ? (
      // The first to go where there is no room: see Statement.
      <span key={k} className="moment">
        {part}
      </span>
    ) : (
      stress(part).map(({ text, level }, i) =>
        level ? (
          <b key={i} className="left" data-level={plain ? undefined : level}>
            {text}
          </b>
        ) : (
          text
        ),
      )
    ),
  );
}
