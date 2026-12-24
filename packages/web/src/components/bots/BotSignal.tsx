import { memo, useId } from "react";
import styles from "../../styles/bots.module.css";

export type Stage = "connect" | "pair" | "review" | "manage";

const amplitude = { connect: 71, pair: 53, review: 37, manage: 21 };
const strands = Array.from({ length: 29 }, (_, i) => (i - 14) / 14);

// The two signals settle into a single tight beam as the identity is verified.
function ribbon(p: number, high: number) {
  return `M-12 ${105 + p * 69} C14 ${126 + p * 72} 60 ${128 + p * 12} 101 ${128 + p * 5}
      C157 ${128 + p * 3} 176 ${128 + (p - 0.36) * high} 222 ${129 + p * 10}
      S290 ${128 - (p - 0.32) * high} 339 ${128 - p * 4}
      C388 ${128 - p * 10} 393 ${165 - p * 62} 453 ${153 - p * 68}`;
}

export const BotSignal = memo(function BotSignal({
  stage,
  online,
}: {
  stage: Stage;
  online?: boolean;
}) {
  const id = useId();
  return (
    <svg className={styles.signal} aria-hidden="true" viewBox="0 0 440 250" data-online={online}>
      <defs>
        <linearGradient id={id}>
          <stop stopColor="#da9a46" stopOpacity=".05" />
          <stop offset=".25" stopColor="#fdb43d" />
          <stop offset=".38" stopColor="#ffd499" />
          <stop offset=".48" stopColor="#a1e9dd" />
          <stop offset=".63" stopColor="#5bb1ff" />
          <stop offset=".8" stopColor="#419af8" />
          <stop offset="1" stopColor="#2b91fb" stopOpacity=".15" />
        </linearGradient>
      </defs>
      <g fill="none">
        {strands.map((p, i) => {
          const d = ribbon(p, amplitude[stage]);
          const bright = i % 5 === 0;
          return (
            <g key={p}>
              <path
                stroke={`url(#${id})`}
                strokeWidth={bright ? 1.1 : 0.72}
                opacity={0.33 + 0.26 * Math.cos(p * 2) + (bright ? 0.32 : 0)}
                d={d}
              />
              {i % 6 === 0 && (
                <path
                  d={d}
                  stroke="#fff7de"
                  strokeLinecap="round"
                  strokeWidth="1.9"
                  strokeDasharray={`2 ${65 + i * 1.3}`}
                  strokeDashoffset={i * 4}
                />
              )}
            </g>
          );
        })}
      </g>
      <image href="/icons/bot-dingtalk.svg" width="440" height="250" />
      {stage === "manage" && online && (
        <g transform="translate(220 128)">
          <circle r="15" stroke="#83d9ac" strokeWidth="1.4" fill="#1e4e39" />
          <path
            d="M-6 0l4 4 8-9"
            fill="none"
            stroke="white"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      )}
    </svg>
  );
});
