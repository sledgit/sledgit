// Visitor events, for the daily check of what people do on the site and what goes wrong.
// Off unless the site is built with a trials server (NEXT_PUBLIC_API_URL) or NEXT_PUBLIC_LOG_URL: then each event is
// one small POST to it.
// What is sent: the event name, the page path, a few fields of the event, and the UTC day. No cookie, no visitor id,
// no wallet address, no time finer than the day. The receiving server must not keep the sender's IP address.
import { API_URL } from "./api";

export const LOG_URL = process.env.NEXT_PUBLIC_LOG_URL ?? (API_URL ? `${API_URL}/log` : "");
export type LogName = "view" | "maker_ask" | "maker_run" | "maker_save" | "maker_enter" | "maker_error" | "page_error" | "wallet_connect" | "wallet_error" | "action_done" | "action_failed";
type Field = string | number | boolean;

const MAX_TEXT = 120;
/** Text with account names, addresses, hashes and e-mails blanked: an error message can quote them. */
export const scrub = (s: string): string => s
  .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>")
  .replace(/\b[\w-]+(\.[\w-]+)*\.(near|testnet|sol|eth)\b/gi, "<account>")
  .replace(/\b0x[0-9a-f]{8,}\b/gi, "<hex>")
  .replace(/\b[1-9A-HJ-NP-Za-km-z]{32,}\b/g, "<key>")
  .replace(/\b[0-9a-f]{40,}\b/gi, "<hash>");
/** The body of one event: only these keys, text cut short, nothing that could identify a visitor. */
export function eventBody(name: LogName, path: string, data: Record<string, Field>, now: Date): string {
  const d: Record<string, Field> = {};
  for (const [k, v] of Object.entries(data).slice(0, 8)) {
    if (/addr|wallet|account|key|email|ip|id$/i.test(k)) continue;
    d[k.slice(0, 24)] = typeof v === "string" ? scrub(v).slice(0, MAX_TEXT) : v;
  }
  return JSON.stringify({ e: name, p: path.slice(0, 80), d, day: now.toISOString().slice(0, 10) });
}

/** Send an event. Returns false when logging is off or the browser refused it; never throws. */
export function logEvent(name: LogName, data: Record<string, Field> = {}): boolean {
  if (!LOG_URL || typeof window === "undefined") return false;
  try { return navigator.sendBeacon(LOG_URL, eventBody(name, location.pathname, data, new Date())); } catch { return false; }
}
