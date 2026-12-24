import type { BotAction, BotConnect, BotConnection, BotList } from "@vael/shared";
import { useEffect, useRef, useState } from "react";
import { ApiError, vaelApi } from "../../api/client.js";
import { replaceConnection } from "../../lib/bots.js";
import { useVaelStore } from "../../store/vael-store.js";

function requestError(error: unknown) {
  if (error instanceof ApiError) return error.message;
  return "Could not reach the Hub. Check your connection and try again.";
}

export function useBots() {
  const [list, setList] = useState<BotList>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  const refresh = useRef<() => void>(() => {});
  const saving = useRef(false);
  const poll = useRef<AbortController | null>(null);

  // Stop polling while hidden. An outgoing mutation invalidates even an already
  // resolved list response, so a late poll cannot restore a rejected request.
  useEffect(() => {
    if (busy) return;
    let timer: number;
    async function read() {
      if (document.hidden || saving.current) return;
      const controller = new AbortController();
      poll.current = controller;
      let delay = 5000;
      try {
        const data = await vaelApi.listBots(controller.signal);
        if (controller.signal.aborted) return;
        if (
          data.connections.some(
            (bot) =>
              !bot.owner ||
              bot.status === "connecting" ||
              bot.pairingDelivery?.status === "sending",
          )
        )
          delay = 1800;
        setList(data);
        setLoadError(undefined);
      } catch (error) {
        if (controller.signal.aborted) return;
        setLoadError(requestError(error));
        if (error instanceof ApiError && [401, 403].includes(error.status ?? 0)) {
          setList(undefined);
          return;
        }
      }
      timer = window.setTimeout(read, delay);
    }
    function stop() {
      window.clearTimeout(timer);
      poll.current?.abort();
    }
    function restart() {
      stop();
      void read();
    }
    refresh.current = restart;
    void read();
    const unsubscribe = useVaelStore.subscribe((state, previous) => {
      if (state.botConnectionRequests !== previous.botConnectionRequests) restart();
    });
    document.addEventListener("visibilitychange", restart);
    return () => {
      unsubscribe();
      stop();
      document.removeEventListener("visibilitychange", restart);
    };
  }, [busy]);

  async function submit(change: BotConnect | { id: string; action: BotAction }) {
    if (saving.current) return;
    saving.current = true;
    poll.current?.abort();
    setProblem(undefined);
    setBusy(true);
    try {
      const { connection } =
        "action" in change
          ? await vaelApi.updateBot(change.id, change.action)
          : await vaelApi.connectBot(change);
      const id = "action" in change ? change.id : connection?.id;
      if (id) setList((old) => old && replaceConnection(old, id, connection));
      return connection;
    } catch (error) {
      setProblem(requestError(error));
      return undefined;
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  function scanned(connection: BotConnection) {
    poll.current?.abort();
    setList((old) => old && replaceConnection(old, connection.id, connection));
    refresh.current();
  }

  return {
    list,
    scanned,
    loadError,
    problem,
    busy,
    refresh: () => refresh.current(),
    submit,
    clearProblem: () => setProblem(undefined),
  };
}
