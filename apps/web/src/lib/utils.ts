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
 * is no valid one. The text is white where that reaches WCAG's 4.5:1 contrast, as on GitHub's
 * default red, and black otherwise: black always reaches it where white doesn't.
 */
export function labelStyle(color: string | null): { backgroundColor: string; color: string } | undefined {
  if (color === null || !/^[0-9a-fA-F]{6}$/.test(color)) return undefined;
  const linear = (at: number) => {
    const channel = parseInt(color.slice(at, at + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * linear(0) + 0.7152 * linear(2) + 0.0722 * linear(4);
  const whiteContrast = 1.05 / (luminance + 0.05);
  return { backgroundColor: `#${color}`, color: whiteContrast >= 4.5 ? "#ffffff" : "#000000" };
}

export function money(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** A run's loop counters, "b2 r1", plus its re-syncs with the default branch once it has any. */
export function rounds(run: { build: number; review: number; resyncs: number }): string {
  const resyncs = run.resyncs ? `, ${run.resyncs} re-sync${run.resyncs > 1 ? "s" : ""}` : "";
  return `b${run.build} r${run.review}${resyncs}`;
}
