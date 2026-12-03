import { useEffect, useRef } from "react";
import { BackHandler } from "react-native";

/**
 * Android's Back button goes back one step inside the app (an open order
 * back to the list, a looked-up day back to today, the Dashboard or Setup
 * tab back to Orders) instead of closing it. Each screen says what "back"
 * means for it while it applies; the most recently opened one wins, so an
 * order opened on top of the list closes before anything else does.
 *
 * Pop-ups (Modal) already close themselves on Back through onRequestClose.
 */

type Entry = { id: number; run: () => void };
let nextId = 1;
const stack: Entry[] = [];
let subscribed = false;

function ensureSubscribed() {
  if (subscribed) return;
  subscribed = true;
  BackHandler.addEventListener("hardwareBackPress", () => {
    const top = stack[stack.length - 1];
    if (!top) return true; // On the main Orders list: stay open (a kitchen tablet shouldn't close by accident).
    top.run();
    return true;
  });
}

/** While `active`, Back runs `onBack` instead of leaving the app. */
export function useBackButton(active: boolean, onBack: () => void): void {
  const handler = useRef(onBack);
  handler.current = onBack;
  useEffect(() => {
    ensureSubscribed();
    if (!active) return;
    const entry: Entry = { id: nextId++, run: () => handler.current() };
    stack.push(entry);
    return () => {
      const i = stack.findIndex((e) => e.id === entry.id);
      if (i >= 0) stack.splice(i, 1);
    };
  }, [active]);
}

/** Makes sure Back never closes the app, even before any screen registers. */
export function keepAppOpenOnBack(): void {
  ensureSubscribed();
}
