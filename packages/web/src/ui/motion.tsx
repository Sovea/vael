import { AnimatePresence, domMax, LazyMotion, MotionConfig, type Transition } from "motion/react";
import * as m from "motion/react-m";
import type { ReactNode } from "react";

export const VAEL_SPRING_SNAPPY: Transition = {
  type: "spring",
  stiffness: 520,
  damping: 38,
  mass: 0.78,
};

export const VAEL_SPRING_GENTLE: Transition = {
  type: "spring",
  stiffness: 360,
  damping: 32,
  mass: 0.9,
};

const COLLAPSIBLE_TRANSITION: Transition = {
  height: VAEL_SPRING_GENTLE,
  opacity: { duration: 0.16, ease: [0.16, 1, 0.3, 1] },
};

/**
 * Interruptible spring height + opacity disclosure.
 * Starts from the live on-screen height when reversed mid-flight and respects
 * `MotionConfig reducedMotion="user"`.
 */
export function CollapsibleMotion({
  open,
  children,
  className,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <AnimatePresence initial={false}>
      {open && (
        <m.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={COLLAPSIBLE_TRANSITION}
          style={{ overflow: "hidden" }}
          className={className}
        >
          {children}
        </m.div>
      )}
    </AnimatePresence>
  );
}

export function VaelMotionProvider({ children }: { children: ReactNode }) {
  return (
    <LazyMotion features={domMax} strict>
      <MotionConfig reducedMotion="user">{children}</MotionConfig>
    </LazyMotion>
  );
}
