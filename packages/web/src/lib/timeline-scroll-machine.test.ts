import { describe, expect, it } from "vitest";
import { type ScrollGeometry, TimelineScrollMachine } from "./timeline-scroll-machine.js";

function geom(overrides: Partial<ScrollGeometry> = {}): ScrollGeometry {
  const scrollHeight = overrides.scrollHeight ?? 5000;
  const clientHeight = overrides.clientHeight ?? 700;
  return {
    scrollTop: overrides.scrollTop ?? Math.max(0, scrollHeight - clientHeight),
    scrollHeight,
    clientHeight,
    innerWidth: overrides.innerWidth ?? 390,
    innerHeight: overrides.innerHeight ?? scrollHeight,
  };
}

describe("TimelineScrollMachine", () => {
  it("stays in following_bottom when Thinking collapses to Reasoning note, ResizeObserver fires before scroll, and streaming grows before the clamp scroll arrives", () => {
    const machine = new TimelineScrollMachine("following_bottom");
    // Settled at bottom during Thinking phase (5130 - 700 = 4430)
    machine.initializeGeometry(geom({ scrollHeight: 5130, clientHeight: 700, scrollTop: 4430 }));

    // Step 1: First prose token arrives -> Thinking unmounts, Reasoning note + line 1 mounts.
    // scrollHeight shrinks 5130 -> 5050, browser clamps scrollTop 4430 -> 4350 and queues `scroll`.
    // ResizeObserver runs BEFORE the queued `scroll` event.
    const roShrinkCmds = machine.onLayoutResize(
      geom({ scrollHeight: 5050, clientHeight: 700, scrollTop: 4350 }),
      { now: 1000, isActiveRun: true, prefersReducedMotion: false },
    );
    expect(machine.state.mode).toBe("following_bottom");
    expect(roShrinkCmds).toEqual([]);

    // Step 2: Before the queued clamp `scroll` fires, streaming prose + footer slot grows
    // scrollHeight 5050 -> 5085 (dist = 35px > 20px upward detach threshold).
    const scrollCmds = machine.onScroll(
      geom({ scrollHeight: 5085, clientHeight: 700, scrollTop: 4350 }),
      { now: 1016, canLoadOlder: false },
    );
    expect(machine.state.mode).toBe("following_bottom");
    expect(machine.state.showScrollToBottom).toBe(false);
    expect(scrollCmds.some((c) => c.type === "capture_anchor")).toBe(false);

    // Step 3: Next ResizeObserver schedules damped follow smoothly to the new bottom.
    const roGrowCmds = machine.onLayoutResize(
      geom({ scrollHeight: 5085, clientHeight: 700, scrollTop: 4350 }),
      { now: 1020, isActiveRun: true, prefersReducedMotion: false },
    );
    expect(machine.state.mode).toBe("following_bottom");
    expect(roGrowCmds).toContainEqual({ type: "schedule_damped_follow" });
  });

  it("stays in following_bottom even if shrink and streaming regrowth happen in the same tick before ResizeObserver observes the shrink", () => {
    const machine = new TimelineScrollMachine("following_bottom");
    machine.initializeGeometry(geom({ scrollHeight: 5130, clientHeight: 700, scrollTop: 4430 }));

    // Browser clamped scrollTop to 4350 on shrink, then another DOM update grew scrollHeight
    // to 5085 before either ResizeObserver or scroll fired. Zero user input occurred.
    machine.onScroll(geom({ scrollHeight: 5085, clientHeight: 700, scrollTop: 4350 }), {
      now: 1500,
      canLoadOlder: false,
    });
    expect(machine.state.mode).toBe("following_bottom");
    expect(machine.state.showScrollToBottom).toBe(false);

    // Streaming continues growing -> ResizeObserver follows bottom without ever showing pill.
    const roCmds = machine.onLayoutResize(
      geom({ scrollHeight: 5260, clientHeight: 700, scrollTop: 4350 }),
      { now: 1520, isActiveRun: true, prefersReducedMotion: false },
    );
    expect(machine.state.mode).toBe("following_bottom");
    expect(machine.state.showScrollToBottom).toBe(false);
    expect(roCmds).toContainEqual({ type: "schedule_damped_follow" });
  });

  it("stays in following_bottom across mobile keyboard dismissal regardless of ResizeObserver vs scroll ordering or delayed compositor scroll", () => {
    const machine = new TimelineScrollMachine("following_bottom");
    // Keyboard open: clientHeight = 350, scrollHeight = 5100, scrollTop = 4750
    machine.initializeGeometry(geom({ scrollHeight: 5100, clientHeight: 350, scrollTop: 4750 }));

    // Order A: ResizeObserver fires first when keyboard closes (clientHeight 350 -> 700, clamped to 4400)
    const roCmds = machine.onLayoutResize(
      geom({ scrollHeight: 5100, clientHeight: 700, scrollTop: 4400 }),
      { now: 2000, isActiveRun: true, prefersReducedMotion: false },
    );
    expect(machine.state.mode).toBe("following_bottom");
    expect(roCmds).toContainEqual({ type: "snap_to_bottom" });

    // 280ms later (well past the old 120ms timer), delayed iOS WebKit compositor scroll arrives
    // while streaming already added 40px below.
    machine.onScroll(geom({ scrollHeight: 5140, clientHeight: 700, scrollTop: 4400 }), {
      now: 2280,
      canLoadOlder: false,
    });
    expect(machine.state.mode).toBe("following_bottom");
    expect(machine.state.showScrollToBottom).toBe(false);

    // Order B: scroll fires BEFORE ResizeObserver on keyboard close
    const machineB = new TimelineScrollMachine("following_bottom");
    machineB.initializeGeometry(geom({ scrollHeight: 5100, clientHeight: 350, scrollTop: 4750 }));
    machineB.onScroll(geom({ scrollHeight: 5100, clientHeight: 700, scrollTop: 4400 }), {
      now: 2000,
      canLoadOlder: false,
    });
    expect(machineB.state.mode).toBe("following_bottom");
    machineB.onLayoutResize(geom({ scrollHeight: 5100, clientHeight: 700, scrollTop: 4400 }), {
      now: 2004,
      isActiveRun: true,
      prefersReducedMotion: false,
    });
    expect(machineB.state.mode).toBe("following_bottom");
  });

  it("synchronizes expected watermark when damped follow encounters a shrink that already clamped scrollTop", () => {
    const machine = new TimelineScrollMachine("following_bottom");
    machine.initializeGeometry(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4300 }));

    // Content grows +60px -> starts damped follow
    const growCmds = machine.onLayoutResize(
      geom({ scrollHeight: 5060, clientHeight: 700, scrollTop: 4300 }),
      { now: 1000, isActiveRun: true, prefersReducedMotion: false },
    );
    expect(growCmds).toContainEqual({ type: "schedule_damped_follow" });

    // Frame 1 advances scrollTop partially
    const f1 = machine.onDampedFrame(
      geom({ scrollHeight: 5060, clientHeight: 700, scrollTop: 4300 }),
      16,
    );
    const setTopCmd = f1.find((c) => c.type === "set_scroll_top");
    expect(setTopCmd).toBeDefined();
    const midTop = setTopCmd?.type === "set_scroll_top" ? setTopCmd.top : 4300;
    expect(midTop).toBeGreaterThan(4300);

    // CollapsibleMotion shrinks scrollHeight to 4980 (maxTop = 4280), clamping scrollTop to 4280
    // before the next rAF frame runs.
    machine.onDampedFrame(geom({ scrollHeight: 4980, clientHeight: 700, scrollTop: 4280 }), 16);
    expect(machine.state.expectedScrollTop).toBe(4280);
    expect(machine.state.dampedFollowActive).toBe(false);

    // Queued clamp scroll arrives after streaming regrows +35px -> still following_bottom!
    machine.onScroll(geom({ scrollHeight: 5015, clientHeight: 700, scrollTop: 4280 }), {
      now: 1050,
      canLoadOlder: false,
    });
    expect(machine.state.mode).toBe("following_bottom");
  });

  it("ignores iOS bottom rubber-band overscroll bounce-back even while streaming grows", () => {
    const machine = new TimelineScrollMachine("following_bottom");
    machine.initializeGeometry(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4300 }));

    // User pulls slightly downward at bottom on iOS: scrollTop overscrolls past maxTop (4345)
    machine.onTouchStart(3000);
    machine.onTouchMove(
      -15,
      3020,
      geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4345 }),
    );
    machine.onScroll(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4345 }), {
      now: 3025,
      canLoadOlder: false,
    });
    machine.onTouchEnd(3040);

    // iOS springs scrollTop back from 4345 -> 4300 while streaming grows +30px (5030)
    machine.onScroll(geom({ scrollHeight: 5030, clientHeight: 700, scrollTop: 4300 }), {
      now: 3090,
      canLoadOlder: false,
    });
    expect(machine.state.mode).toBe("following_bottom");
    expect(machine.state.showScrollToBottom).toBe(false);
  });

  it("immediately detaches to user_reading on upward wheel, touch drag, keyboard, and scrollbar thumb drag without fighting damped follow", () => {
    // 1. Upward wheel mid-damped-follow
    const mWheel = new TimelineScrollMachine("following_bottom");
    mWheel.initializeGeometry(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4300 }));
    mWheel.onLayoutResize(geom({ scrollHeight: 5060, clientHeight: 700, scrollTop: 4300 }), {
      now: 100,
      isActiveRun: true,
      prefersReducedMotion: false,
    });
    const wheelCmds = mWheel.onWheel(
      -24,
      110,
      geom({ scrollHeight: 5060, clientHeight: 700, scrollTop: 4300 }),
    );
    expect(mWheel.state.mode).toBe("user_reading");
    expect(wheelCmds).toContainEqual({ type: "cancel_follow" });
    expect(wheelCmds).toContainEqual({ type: "capture_anchor" });

    // 2. Upward touch swipe (finger moving down => deltaY > 6)
    const mTouch = new TimelineScrollMachine("following_bottom");
    mTouch.initializeGeometry(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4300 }));
    mTouch.onTouchStart(200);
    const touchCmds = mTouch.onTouchMove(
      14,
      216,
      geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4300 }),
    );
    expect(mTouch.state.mode).toBe("user_reading");
    expect(touchCmds).toContainEqual({ type: "cancel_follow" });

    // 3. Keyboard PageUp
    const mKey = new TimelineScrollMachine("following_bottom");
    mKey.initializeGeometry(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4300 }));
    mKey.onKeyDown("PageUp", 300, geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4300 }));
    expect(mKey.state.mode).toBe("user_reading");

    // 4. Desktop native scrollbar thumb drag (even after holding thumb still for 3 seconds!)
    const mBar = new TimelineScrollMachine("following_bottom");
    mBar.initializeGeometry(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4300 }));
    mBar.onPointerDown(1000, { isScrollbarTarget: true, isTouch: false });
    const barCmds = mBar.onScroll(
      geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4220 }),
      {
        now: 4000,
        canLoadOlder: false,
      },
    );
    expect(mBar.state.mode).toBe("user_reading");
    expect(barCmds).toContainEqual({ type: "cancel_follow" });
    expect(barCmds).toContainEqual({ type: "capture_anchor" });
  });

  it("detaches cleanly on OS non-gesture jump-to-top (e.g. iOS status-bar tap or Find-in-Page)", () => {
    const machine = new TimelineScrollMachine("following_bottom");
    machine.initializeGeometry(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4300 }));

    // Frame 1: iOS status-bar tap starts scrolling up 80px -> does NOT snap back & cancel animation
    const f1 = machine.onScroll(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4220 }), {
      now: 5000,
      canLoadOlder: false,
    });
    expect(f1.some((c) => c.type === "snap_to_bottom")).toBe(false);

    // Frame 2: Scroll continues past OS jump threshold (4300 - 4050 = 250px > 120px) -> detaches!
    const f2 = machine.onScroll(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4050 }), {
      now: 5016,
      canLoadOlder: false,
    });
    expect(machine.state.mode).toBe("user_reading");
    expect(machine.state.showScrollToBottom).toBe(true);
    expect(f2).toContainEqual({ type: "cancel_follow" });

    // Short thread direct jump to top (scrollTop = 0) also detaches immediately
    const shortMachine = new TimelineScrollMachine("following_bottom");
    shortMachine.initializeGeometry(geom({ scrollHeight: 780, clientHeight: 700, scrollTop: 80 }));
    shortMachine.onScroll(geom({ scrollHeight: 780, clientHeight: 700, scrollTop: 0 }), {
      now: 5000,
      canLoadOlder: false,
    });
    expect(shortMachine.state.mode).toBe("user_reading");
  });

  it("re-attaches to following_bottom on long mobile momentum scroll down and clears unread indicator", () => {
    const machine = new TimelineScrollMachine("following_bottom");
    machine.initializeGeometry(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 4300 }));

    // User scrolls up to read earlier history while run streams
    machine.onTouchStart(1000);
    machine.onTouchMove(40, 1020, geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 3500 }));
    machine.onTouchEnd(1040);
    machine.onLayoutResize(geom({ scrollHeight: 5200, clientHeight: 700, scrollTop: 3500 }), {
      now: 1200,
      isActiveRun: true,
      prefersReducedMotion: false,
    });
    expect(machine.state.mode).toBe("user_reading");
    expect(machine.state.hasUnreadBelow).toBe(true);
    expect(machine.state.showScrollToBottom).toBe(true);

    // User flicks downward; 1.2s later momentum glide reaches within 10px of bottom
    machine.onTouchStart(2000);
    machine.onTouchMove(
      -60,
      2020,
      geom({ scrollHeight: 5200, clientHeight: 700, scrollTop: 3700 }),
    );
    machine.onTouchEnd(2040);
    machine.onScroll(geom({ scrollHeight: 5200, clientHeight: 700, scrollTop: 4350 }), {
      now: 3100,
      canLoadOlder: false,
    });
    const reattachCmds = machine.onScroll(
      geom({ scrollHeight: 5200, clientHeight: 700, scrollTop: 4490 }),
      { now: 3250, canLoadOlder: false },
    );
    expect(machine.state.mode).toBe("following_bottom");
    expect(machine.state.hasUnreadBelow).toBe(false);
    expect(machine.state.showScrollToBottom).toBe(false);
    expect(reattachCmds).toContainEqual({ type: "clear_anchor" });
  });

  it("preserves exact scrollTop on head-prepend without falsely flagging unread-below", () => {
    const machine = new TimelineScrollMachine("user_reading");
    machine.initializeGeometry(geom({ scrollHeight: 2000, clientHeight: 700, scrollTop: 20 }));
    machine.recordPreLoadOlderHeight(2000);

    // 1400px of earlier turns prepended at top
    const commitCmds = machine.onCommitLayout(
      geom({ scrollHeight: 3400, clientHeight: 700, scrollTop: 20 }),
      { now: 1000, isPrependRender: true, hasPendingDeepLink: false },
    );
    expect(commitCmds).toContainEqual({ type: "set_scroll_top", top: 1420 });
    expect(machine.state.expectedScrollTop).toBe(1420);

    // Follow-up ResizeObserver sees suppressUnreadOnNextResize and does NOT set hasUnreadBelow
    machine.onLayoutResize(geom({ scrollHeight: 3400, clientHeight: 700, scrollTop: 1420 }), {
      now: 1016,
      isActiveRun: true,
      prefersReducedMotion: false,
    });
    expect(machine.state.hasUnreadBelow).toBe(false);
  });

  it("followBottom resets reading state, hides jump pill, and snaps to bottom", () => {
    const machine = new TimelineScrollMachine("user_reading");
    machine.initializeGeometry(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 2000 }));
    machine.onNewContentAppended(geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 2000 }));
    expect(machine.state.hasUnreadBelow).toBe(true);
    expect(machine.state.showScrollToBottom).toBe(true);

    const cmds = machine.followBottom(
      geom({ scrollHeight: 5000, clientHeight: 700, scrollTop: 2000 }),
    );
    expect(machine.state.mode).toBe("following_bottom");
    expect(machine.state.hasUnreadBelow).toBe(false);
    expect(machine.state.showScrollToBottom).toBe(false);
    expect(machine.state.expectedScrollTop).toBe(4300);
    expect(cmds).toContainEqual({ type: "clear_anchor" });
    expect(cmds).toContainEqual({ type: "snap_to_bottom" });
  });
});
