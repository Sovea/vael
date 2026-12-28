import { Slider } from "@base-ui/react/slider";
import type { AgentCatalogEntry, AgentConfigOption, AgentConfigOptionChoice } from "@vael/shared";
import type { CSSProperties } from "react";
import styles from "../styles/effort-slider.module.css";

const KNOWN_THINKING_OPTION_IDS = new Set([
  "thought_level",
  "reasoning_effort",
  "thinking_effort",
  "thinking_level",
  "effort",
]);

const KNOWN_MODE_OPTION_IDS = new Set(["mode", "session_mode"]);

export function isThinkingConfigOption(opt: AgentConfigOption): boolean {
  if (opt.options.length < 2) return false;
  if (opt.category === "thought_level" || opt.category === "reasoning_effort") return true;
  return KNOWN_THINKING_OPTION_IDS.has(opt.id.toLowerCase());
}

export function isModeConfigOption(opt: AgentConfigOption): boolean {
  if (opt.options.length < 2) return false;
  if (opt.category === "mode") return true;
  return KNOWN_MODE_OPTION_IDS.has(opt.id.toLowerCase());
}

export function resolveModelDisplayName(
  agent: AgentCatalogEntry | null | undefined,
  modelSlug: string,
  providerDefaultLabel = "Provider default",
): string {
  if (!modelSlug || modelSlug === "default") {
    return agent?.defaultModel && agent.defaultModel !== "default"
      ? resolveModelDisplayName(agent, agent.defaultModel, providerDefaultLabel)
      : providerDefaultLabel;
  }
  const modelOpt = agent?.configOptions.find(
    (opt) => opt.category === "model" || opt.id === "model",
  );
  const matched = modelOpt?.options.find((choice) => choice.value === modelSlug);
  if (matched?.name?.trim()) {
    return matched.name.trim();
  }
  return modelSlug;
}

export function formatShortStopLabel(label: string, _totalStops: number): string {
  return label.trim();
}

const SIGNAL_BAR_SLOTS = [0, 1, 2, 3, 4] as const;

export function EffortSignalMeter({
  levelIndex,
  totalLevels,
  size = "sm",
}: {
  levelIndex: number;
  totalLevels: number;
  size?: "sm" | "md";
}) {
  const barCount = Math.min(Math.max(totalLevels, 3), 5);
  const ratio = totalLevels <= 1 ? 1 : (levelIndex + 1) / totalLevels;
  const litCount = Math.max(1, Math.min(barCount, Math.round(ratio * barCount)));
  const maxPx = size === "md" ? 12 : 10;
  const minPx = size === "md" ? 4 : 3.5;

  return (
    <span className={styles.signalMeter} data-size={size} aria-hidden="true">
      {SIGNAL_BAR_SLOTS.slice(0, barCount).map((slot) => {
        const isLit = slot < litCount;
        const isPeak = isLit && slot === litCount - 1 && litCount >= barCount;
        const stepHeight =
          barCount <= 1 ? maxPx : minPx + ((maxPx - minPx) * slot) / (barCount - 1);
        return (
          <span
            key={slot}
            className={styles.signalBar}
            data-lit={isLit ? "true" : "false"}
            data-peak={isPeak ? "true" : "false"}
            style={{
              height: `${stepHeight.toFixed(1)}px`,
              transitionDelay: `${slot * 28}ms`,
              transform: isLit ? "scaleY(1)" : "scaleY(0.84)",
            }}
          />
        );
      })}
    </span>
  );
}

export function ThinkingEffortSlider({
  option,
  value,
  onChange,
}: {
  option: AgentConfigOption;
  value: string;
  onChange: (nextValue: string) => void;
}) {
  const choices: AgentConfigOptionChoice[] = option.options;
  const maxIndex = Math.max(1, choices.length - 1);
  const rawIdx = choices.findIndex((c) => c.value === value);
  const activeIndex = Math.max(rawIdx, 0);
  const activeChoice = choices[activeIndex];
  const intensity = maxIndex > 0 ? activeIndex / maxIndex : 0.5;
  const useSegmented = choices.length <= 4;

  function handleIndexChange(nextIdx: number) {
    const clamped = Math.max(0, Math.min(choices.length - 1, Math.round(nextIdx)));
    const nextChoice = choices[clamped];
    if (nextChoice && nextChoice.value !== value) {
      onChange(nextChoice.value);
    }
  }

  return (
    <div
      className={styles.sliderBlock}
      style={{ "--effort-intensity": intensity.toFixed(2) } as CSSProperties}
    >
      <div className={styles.sliderHeader}>
        <span className={styles.sliderLabel}>{option.name}</span>
        <span className={styles.sliderValueReadout}>
          <EffortSignalMeter levelIndex={activeIndex} totalLevels={choices.length} size="md" />
          <span>{activeChoice?.name || activeChoice?.value || value}</span>
        </span>
      </div>

      {useSegmented ? (
        <fieldset
          className={styles.segmentedControl}
          aria-label={option.name}
          onKeyDown={(event) => {
            let targetIdx: number | null = null;
            if (event.key === "ArrowRight" || event.key === "ArrowDown") {
              targetIdx = Math.min(choices.length - 1, activeIndex + 1);
            } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
              targetIdx = Math.max(0, activeIndex - 1);
            } else if (event.key === "Home") {
              targetIdx = 0;
            } else if (event.key === "End") {
              targetIdx = choices.length - 1;
            }
            if (targetIdx !== null) {
              event.preventDefault();
              event.stopPropagation();
              handleIndexChange(targetIdx);
              const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("button");
              buttons[targetIdx]?.focus();
            }
          }}
        >
          {choices.map((ch, idx) => {
            const fullName = ch.name || ch.value;
            const active = idx === activeIndex;
            return (
              <button
                key={ch.value}
                type="button"
                aria-pressed={active}
                className={styles.segmentBtn}
                data-active={active ? "true" : "false"}
                title={ch.description ? `${fullName} — ${ch.description}` : fullName}
                onClick={() => handleIndexChange(idx)}
              >
                {formatShortStopLabel(fullName, choices.length)}
              </button>
            );
          })}
        </fieldset>
      ) : (
        <Slider.Root
          className={styles.sliderRoot}
          min={0}
          max={maxIndex}
          step={1}
          value={activeIndex}
          thumbAlignment="center"
          onValueChange={(nextVal) => {
            if (typeof nextVal === "number") {
              handleIndexChange(nextVal);
            }
          }}
        >
          <Slider.Control className={styles.sliderControl}>
            <Slider.Track className={styles.sliderTrack}>
              <Slider.Indicator className={styles.sliderIndicator} />
              <div className={styles.tickLayer} aria-hidden="true">
                {choices.map((ch, idx) => {
                  const pct = maxIndex > 0 ? (idx / maxIndex) * 100 : 0;
                  return (
                    <span
                      key={ch.value}
                      className={styles.tickMark}
                      data-passed={idx <= activeIndex ? "true" : "false"}
                      data-current={idx === activeIndex ? "true" : "false"}
                      style={{ left: `${pct}%` }}
                    />
                  );
                })}
              </div>
              <Slider.Thumb
                className={styles.sliderThumb}
                getAriaLabel={() => option.name}
                getAriaValueText={(_formatted, val) => {
                  const choice = choices[val];
                  return choice?.name || choice?.value || String(val);
                }}
              />
            </Slider.Track>
          </Slider.Control>

          <div
            className={styles.stopLabels}
            style={{ gridTemplateColumns: `repeat(${choices.length}, minmax(0, 1fr))` }}
          >
            {choices.map((ch, idx) => {
              const fullName = ch.name || ch.value;
              return (
                <button
                  key={ch.value}
                  type="button"
                  className={styles.stopLabelBtn}
                  data-active={idx === activeIndex ? "true" : "false"}
                  title={ch.description ? `${fullName} — ${ch.description}` : fullName}
                  onClick={() => handleIndexChange(idx)}
                >
                  {formatShortStopLabel(fullName, choices.length)}
                </button>
              );
            })}
          </div>
        </Slider.Root>
      )}

      {activeChoice?.description && (
        <p className={styles.sliderDescription}>{activeChoice.description}</p>
      )}
    </div>
  );
}
