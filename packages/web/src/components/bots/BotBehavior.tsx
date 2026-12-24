import { Switch } from "@base-ui/react/switch";
import {
  type BotAction,
  type BotConnection,
  type BotPreferences,
  BotPreferencesSchema,
} from "@vael/shared";
import { Check, ChevronRight, MessageSquareText, RotateCcw, TriangleAlert } from "lucide-react";
import { useEffect, useId, useState } from "react";
import styles from "../../styles/bot-behavior.module.css";
import common from "../../styles/bots.module.css";
import ui from "../../styles/ui.module.css";
import type { PairedChat } from "./BotElements.js";

type EditorProps = {
  bot: BotConnection;
  busy: boolean;
  onAction: (action: BotAction) => void;
};
const languages = {
  auto: "Auto",
  en: "English",
  zh: "Chinese",
  ja: "Japanese",
  ko: "Korean",
  fr: "French",
  es: "Spanish",
  de: "German",
};
const voices = { natural: "Natural", professional: "Professional", friendly: "Friendly" };
const lengths = { balanced: "Balanced", concise: "Concise", detailed: "Detailed" };
const formats = { auto: "Auto", markdown: "Markdown", plain: "Plain text" };
const defaults = BotPreferencesSchema.parse({});

function delivery(bot: BotConnection, settings: BotPreferences) {
  if (settings.response.streaming === "off") return "Final replies";
  if (bot.cardStatus === "permission" || bot.cardStatus === "unavailable")
    return "Streaming unavailable";
  return bot.cardStatus === "available" ? "Streaming active" : "Stream when available";
}

export function BehaviorLink({
  bot,
  busy,
  open,
}: {
  bot: BotConnection;
  busy: boolean;
  open: () => void;
}) {
  const settings = bot.preferences ?? defaults;
  return (
    <button type="button" className={styles.entry} onClick={open} disabled={busy}>
      <span>
        Behavior &amp; replies
        <small>
          {settings.instructions
            ? "Custom instructions"
            : settings.language === "auto"
              ? voices[settings.style]
              : languages[settings.language]}{" "}
          · {formats[settings.response.format]} · {delivery(bot, settings)}
        </small>
      </span>
      <ChevronRight size={16} />
    </button>
  );
}

function Instructions({
  value,
  change,
  group = false,
}: {
  value: string;
  change: (value: string) => void;
  group?: boolean;
}) {
  return (
    <label className={styles.instructions}>
      <span>
        {group ? "Override for this group" : "Bot instructions"}
        <small>{value.length.toLocaleString()} / 4,000</small>
      </span>
      <textarea
        aria-label={group ? "Group instructions" : "Bot instructions"}
        className={ui.textarea}
        rows={4}
        maxLength={4000}
        value={value}
        placeholder={
          group
            ? "Leave blank to use the bot’s instructions."
            : "Lead with the result. Call out risks and suggest one next step."
        }
        onChange={(e) => change(e.target.value)}
      />
    </label>
  );
}

function Choice<T extends string>({
  label,
  items,
  value,
  change,
}: {
  label: string;
  items: Record<T, string>;
  value: T;
  change: (value: T) => void;
}) {
  return (
    <label className={ui.field}>
      <span className={ui.fieldLabel}>{label}</span>
      <select className={ui.select} value={value} onChange={(e) => change(e.target.value as T)}>
        {(Object.keys(items) as T[]).map((key) => (
          <option key={key} value={key}>
            {items[key]}
          </option>
        ))}
      </select>
    </label>
  );
}

function Preview({ settings, bot }: { settings: BotPreferences; bot: BotConnection }) {
  const { response, style, detail } = settings;
  const streaming = response.streaming === "auto";
  const rich = response.format !== "plain";
  const [step, setStep] = useState(3);
  useEffect(() => {
    if (step === 3) return;
    const timer = window.setTimeout(() => setStep(step + 1), step === 0 ? 800 : 620);
    return () => window.clearTimeout(timer);
  }, [step]);
  const headline = {
    natural: "Ready to release",
    professional: "Release checks passed",
    friendly: "All clear to ship!",
  }[style];
  const issue =
    (streaming || rich) && (bot.cardStatus === "permission" || bot.cardStatus === "unavailable");
  return (
    <aside className={styles.preview} aria-label="Local reply preview">
      <div className={styles.previewHead}>
        <strong>Local preview</strong>
        {streaming && (
          <button
            type="button"
            className={common.link}
            disabled={step !== 3}
            onClick={() => setStep(response.progress ? 0 : 1)}
          >
            <RotateCcw size={13} /> Replay
          </button>
        )}
      </div>
      <div className={styles.thread}>
        <div className={styles.prompt}>Can we ship this release?</div>
        <div className={styles.author}>
          <MessageSquareText size={14} />
          <strong>{bot.label}</strong>
        </div>
        <div className={styles.message} data-rich={rich}>
          {step === 0 ? (
            <span className={styles.progress}>Working…</span>
          ) : (
            <>
              <div>{rich ? <strong>{headline}</strong> : headline}</div>
              {step >= 2 && (
                <div>
                  {detail === "concise"
                    ? "All 24 tests passed."
                    : "All 24 tests passed on the latest build."}
                </div>
              )}
              {step === 3 && detail !== "concise" && (
                <div className={styles.lines}>
                  <div>• No open blockers</div>
                  <div>• Staging is healthy</div>
                </div>
              )}
              {step === 3 && detail === "detailed" && (
                <div>Next, tag the build and publish the release notes.</div>
              )}
            </>
          )}
          {step !== 3 && <span className={styles.caret} aria-hidden="true" />}
        </div>
      </div>
      <p className={styles.caption}>English layout sample. No model call or message sent.</p>
      <div className={styles.capability} data-issue={issue}>
        <strong>
          {issue ? (
            <TriangleAlert size={15} />
          ) : (
            bot.cardStatus === "available" && streaming && <Check size={15} />
          )}{" "}
          {delivery(bot, settings)}
        </strong>
        <p>
          {issue && bot.cardStatus === "permission" ? (
            <>
              Allow <code>AICard.Instance.Write</code> in DingTalk. Until then, the bot sends the
              full reply when ready.
            </>
          ) : issue ? (
            "DingTalk declined the card. The bot will send ordinary messages and try cards again later."
          ) : !streaming ? (
            rich ? (
              "Only the final answer is sent. Tables and code can still appear in a card."
            ) : (
              "DingTalk receives the complete answer when the task finishes."
            )
          ) : (
            <>
              Enable <code>AICard.Instance.Write</code> in DingTalk to update one card. Providers
              that don’t label final answers may show draft text before a tool call.
            </>
          )}
        </p>
      </div>
    </aside>
  );
}

export function BehaviorEditor({ bot, busy, onAction }: EditorProps) {
  const switchId = useId();
  const [draft, setDraft] = useState(() => bot.preferences ?? defaults);
  const { response } = draft;
  const canShowProgress = response.streaming === "auto" || response.format !== "plain";
  return (
    <form
      className={styles.editor}
      onSubmit={(e) => {
        e.preventDefault();
        onAction({ action: "preferences", preferences: draft });
      }}
    >
      <div className={styles.columns}>
        <fieldset disabled={busy} className={styles.controls}>
          <div>
            <Instructions
              value={draft.instructions}
              change={(instructions) => setDraft({ ...draft, instructions })}
            />
            <p>
              Providers append this to the system prompt or include it with each request. Leave out
              secrets.
            </p>
          </div>
          <div className={styles.choices}>
            <Choice
              label="Language"
              items={languages}
              value={draft.language}
              change={(language) => setDraft({ ...draft, language })}
            />
            <Choice
              label="Tone"
              items={voices}
              value={draft.style}
              change={(style) => setDraft({ ...draft, style })}
            />
            <Choice
              label="Detail"
              items={lengths}
              value={draft.detail}
              change={(detail) => setDraft({ ...draft, detail })}
            />
          </div>
          <p className={styles.scope}>
            New topics use these settings. Send <code>/new</code> to start one.
          </p>
          <div className={styles.delivery}>
            <Choice
              label="Reply format"
              items={formats}
              value={response.format}
              change={(format) => setDraft({ ...draft, response: { ...response, format } })}
            />
            <Choice
              label="Streaming"
              items={{ auto: "Automatic", off: "Off" }}
              value={response.streaming}
              change={(value) =>
                setDraft({ ...draft, response: { ...response, streaming: value } })
              }
            />
          </div>
          <label htmlFor={switchId} className={styles.switch} data-disabled={!canShowProgress}>
            <span>
              Show progress{" "}
              <small>
                {response.streaming === "auto"
                  ? "Show status and recent tool activity on cards."
                  : "Include recent tool activity on result cards."}
              </small>
            </span>
            <Switch.Root
              id={switchId}
              className={ui.switchRoot}
              disabled={!canShowProgress || busy}
              checked={canShowProgress && response.progress}
              onCheckedChange={(progress) =>
                setDraft({ ...draft, response: { ...response, progress } })
              }
            >
              <Switch.Thumb className={ui.switchThumb} />
            </Switch.Root>
          </label>
        </fieldset>
        <Preview key={JSON.stringify(response)} settings={draft} bot={bot} />
      </div>
      <div className={styles.footer}>
        <button
          type="button"
          className={common.link}
          disabled={busy}
          onClick={() => setDraft(defaults)}
        >
          Restore defaults
        </button>
        <button className={`${ui.btn} ${ui.btnPrimary}`} type="submit" disabled={busy}>
          {busy ? "Saving…" : "Save changes"}
        </button>
      </div>
    </form>
  );
}

export function GroupInstructions({
  chat,
  bot,
  busy,
  onAction,
}: EditorProps & { chat: PairedChat }) {
  const [value, setValue] = useState(chat.instructions ?? "");
  return (
    <form
      className={common.form}
      onSubmit={(e) => {
        e.preventDefault();
        onAction({ action: "chatInstructions", chatId: chat.id, instructions: value });
      }}
    >
      <p>
        Replace the bot instructions for new topics in <strong>{chat.name}</strong>. Language, tone
        and detail still come from {bot.label}.
      </p>
      {bot.preferences?.instructions && (
        <details className={styles.inherited}>
          <summary>View bot instructions</summary>
          <p>{bot.preferences.instructions}</p>
        </details>
      )}
      <Instructions group value={value} change={setValue} />
      <p>
        {value.trim()
          ? "Clear this field to inherit the bot instructions."
          : "Using the bot instructions."}{" "}
        Send <code>/new</code> after saving to try the change.
      </p>
      <button type="submit" disabled={busy} className={`${ui.btn} ${ui.btnPrimary}`}>
        {busy ? "Saving…" : value.trim() ? "Save group instructions" : "Use bot instructions"}
      </button>
    </form>
  );
}
