import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/** "3 minutes ago" from an ISO time; the exact time goes in a title. */
export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/**
 * A label badge's colors from its GitHub color (6 hex digits without `#`), or undefined when there
 * is no valid one. The text is black or white by GitHub's own rule: the background's perceived
 * lightness against a fixed threshold.
 */
export function labelStyle(color: string | null): { backgroundColor: string; color: string } | undefined {
  if (color === null || !/^[0-9a-fA-F]{6}$/.test(color)) return undefined;
  const channel = (at: number) => parseInt(color.slice(at, at + 2), 16);
  const lightness = (0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4)) / 255;
  return { backgroundColor: `#${color}`, color: lightness > 0.453 ? "#000000" : "#ffffff" };
}

export function money(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** A run's loop counters, "b2 r1", plus its re-syncs with the default branch once it has any. */
export function rounds(run: { build: number; review: number; resyncs: number }): string {
  const resyncs = run.resyncs ? `, ${run.resyncs} re-sync${run.resyncs > 1 ? "s" : ""}` : "";
  return `b${run.build} r${run.review}${resyncs}`;
}
