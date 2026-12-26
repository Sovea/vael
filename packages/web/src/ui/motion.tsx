import { domAnimation, LazyMotion, MotionConfig, type Transition } from "motion/react";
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

export function VaelMotionProvider({ children }: { children: ReactNode }) {
  return (
    <LazyMotion features={domAnimation} strict>
      <MotionConfig reducedMotion="user">{children}</MotionConfig>
    </LazyMotion>
  );
}
