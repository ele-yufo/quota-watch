"use client";
import { useSyncExternalStore } from "react";

/** A phone: wider arcs, with the sentence above them. */
const query = "(max-width: 760px)";
const subscribe = (changed: () => void) => {
  const media = matchMedia(query);
  media.addEventListener("change", changed);
  return () => media.removeEventListener("change", changed);
};
export const useNarrow = () =>
  useSyncExternalStore(
    subscribe,
    () => matchMedia(query).matches,
    () => false,
  );
