import type { TaskDetail } from "@vael/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "./vael-store.js";

function summaryTask(id: string, title = id): TaskDetail {
  return {
    id,
    title,
    titleSource: "user",
    titleVersion: 1,
    specMd: "",
    status: "active",
    preferredNodeId: "node_local",
    defaultAgentId: "mock",
    defaultModel: "default",
    createdAt: 1_000,
    updatedAt: 2_000,
    closedAt: null,
    mounts: [],
    portLeases: [],
    runs: [],
    decisions: [],
    pendingPermissions: [],
    pendingElicitations: [],
    artifacts: [],
    rewinds: [],
    reviews: [],
    counsels: [],
    queuedMessages: [],
    queuePausedReason: null,
    consecutiveFailures: 0,
    totalRuns: 0,
    hasMoreRuns: false,
  };
}

describe("Prefetch scheduling, abort promotion, and non-blocking bootstrap", () => {
  const initialSnapshot = useVaelStore.getState();

  afterEach(() => {
    vi.restoreAllMocks();
    useVaelStore.setState(initialSnapshot, true);
  });

  it("caps speculative prefetch concurrency to 1 and promotes an in-flight prefetch on click instead of aborting it", async () => {
    const taskA = summaryTask("tsk_a", "Task A");
    const taskB = summaryTask("tsk_b", "Task B");

    const signals = new Map<string, AbortSignal | undefined>();
    const resolvers = new Map<string, (task: TaskDetail) => void>();

    const getTaskSpy = vi.spyOn(vaelApi, "getTask").mockImplementation(
      (taskId, options) =>
        new Promise((resolve, reject) => {
          signals.set(taskId, options?.signal);
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
          resolvers.set(taskId, (t) => resolve({ task: t }));
        }),
    );
    vi.spyOn(vaelApi, "listEvents").mockResolvedValue({ events: [] });

    useVaelStore.setState({
      tasks: [taskA, taskB],
      loadedTaskDetails: {},
      loadedTaskEvents: {},
      taskDetailErrors: {},
    });

    // Hovering task A starts a speculative prefetch
    useVaelStore.getState().prefetchTask("tsk_a");
    expect(getTaskSpy).toHaveBeenCalledTimes(1);
    expect(signals.get("tsk_a")?.aborted).toBe(false);

    // Hovering task B aborts task A's speculative prefetch (concurrency cap = 1)
    useVaelStore.getState().prefetchTask("tsk_b");
    expect(signals.get("tsk_a")?.aborted).toBe(true);
    expect(getTaskSpy).toHaveBeenCalledTimes(2);
    expect(signals.get("tsk_b")?.aborted).toBe(false);

    // Clicking task B promotes its in-flight prefetch without re-requesting;
    // subsequent cancelPrefetch (from onMouseLeave) must NOT abort the promoted navigation.
    useVaelStore.getState().selectTask("tsk_b");
    expect(getTaskSpy).toHaveBeenCalledTimes(2);
    useVaelStore.getState().cancelPrefetch("tsk_b");
    expect(signals.get("tsk_b")?.aborted).toBe(false);

    resolvers.get("tsk_b")?.(taskB);
    await vi.waitFor(() => {
      expect(useVaelStore.getState().loadedTaskDetails.tsk_b).toBe(true);
    });
  });

  it("completes bootstrap() without blocking on a slow listAgents() registry fetch", async () => {
    const taskA = summaryTask("tsk_boot", "Boot Task");
    let resolveAgents!: (val: { agents: [] }) => void;

    vi.spyOn(vaelApi, "getAuthStatus").mockResolvedValue({
      authRequired: false,
      authenticated: true,
    });
    vi.spyOn(vaelApi, "listTasks").mockResolvedValue({ tasks: [taskA] });
    vi.spyOn(vaelApi, "listNodes").mockResolvedValue({ nodes: [] });
    vi.spyOn(vaelApi, "getSettings").mockResolvedValue({ settings: initialSnapshot.settings });
    vi.spyOn(vaelApi, "listRepos").mockResolvedValue({ repos: [] });
    vi.spyOn(vaelApi, "listRepoEdges").mockResolvedValue({ edges: [] });
    vi.spyOn(vaelApi, "listProfiles").mockResolvedValue({ profiles: [] });
    vi.spyOn(vaelApi, "getTask").mockResolvedValue({ task: taskA });
    vi.spyOn(vaelApi, "listEvents").mockResolvedValue({ events: [] });
    vi.spyOn(vaelApi, "listSkills").mockResolvedValue({ skills: [] });
    vi.spyOn(vaelApi, "getAgentSetupProgress").mockResolvedValue({ progress: [] });
    vi.spyOn(vaelApi, "getSystemUpdate").mockResolvedValue({ update: null as never });
    vi.spyOn(vaelApi, "listAgents").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAgents = resolve;
        }),
    );

    useVaelStore.setState({ bootstrapped: false, selectedTaskId: "tsk_boot" });

    // bootstrap() must resolve BEFORE listAgents() settles
    await useVaelStore.getState().bootstrap();
    expect(useVaelStore.getState().bootstrapped).toBe(true);
    expect(useVaelStore.getState().loadedTaskDetails.tsk_boot).toBe(true);

    resolveAgents({ agents: [] });
  });
});
