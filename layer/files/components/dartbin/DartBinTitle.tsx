"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { APP_VERSION_DISPLAY, PRODUCT_NAME } from "@/lib/branding";
import {
  VERSION_SHOWN_MS,
  brandVersionText,
  scrambleFrame,
  scrambleFrameCount,
} from "../PiWebTitle";

function useScramble(target: string): string {
  const [text, setText] = useState(target);
  const shownRef = useRef(target);
  useEffect(() => {
    if (shownRef.current === target) return;
    shownRef.current = target;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setText(target);
      return;
    }
    const totalFrames = scrambleFrameCount(target);
    let frame = 0;
    let request = 0;
    const step = () => {
      frame += 1;
      setText(scrambleFrame(target, frame));
      if (frame < totalFrames) request = requestAnimationFrame(step);
    };
    setText(scrambleFrame(target, 0));
    request = requestAnimationFrame(step);
    return () => cancelAnimationFrame(request);
  }, [target]);
  return text;
}

/**
 * Sidebar header brand button when files sit below sessions (`stacked` layout),
 * rendering `PRODUCT_NAME` ("DartBin Pi") while reusing upstream scramble logic.
 */
export function DartBinTitle({ onWidthChange }: { onWidthChange?: () => void }) {
  const { t } = useI18n();
  const [versionShown, setVersionShown] = useState(false);
  const revertTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const piVersion = process.env.NEXT_PUBLIC_PI_VERSION;
  const text = useScramble(versionShown ? brandVersionText(APP_VERSION_DISPLAY, piVersion) : PRODUCT_NAME);

  useLayoutEffect(() => {
    onWidthChange?.();
  }, [text.length, onWidthChange]);

  useEffect(() => () => {
    if (revertTimerRef.current) clearTimeout(revertTimerRef.current);
  }, []);

  const handleClick = () => {
    if (revertTimerRef.current) clearTimeout(revertTimerRef.current);
    revertTimerRef.current = null;
    if (versionShown) {
      setVersionShown(false);
      return;
    }
    setVersionShown(true);
    revertTimerRef.current = setTimeout(() => {
      revertTimerRef.current = null;
      setVersionShown(false);
    }, VERSION_SHOWN_MS);
  };

  return (
    <button
      type="button"
      className={`sidebar-brand${versionShown ? " is-version" : ""}`}
      aria-label={t("sidebar.dartbinBrandLabel", {
        product: PRODUCT_NAME,
        app: APP_VERSION_DISPLAY,
        pi: piVersion ?? "0.0.0",
      })}
      onClick={handleClick}
    >
      {text}
    </button>
  );
}
