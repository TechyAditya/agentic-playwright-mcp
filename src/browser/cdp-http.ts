/**
 * Plain-HTTP Chrome DevTools Protocol helpers.
 *
 * When a single misbehaving tab blocks Playwright's `connectOverCDP`, Chrome's
 * HTTP endpoints (`/json/list` and `/json/close/<id>`) usually still answer.
 * Using them as a fallback lets `browser_tabs` list and close a stuck tab
 * without killing the Chrome process and dropping authenticated sessions.
 */

import { getHeadersWithAuth } from "./cdp.helpers.js";

export interface HttpCdpPageTarget {
  targetId: string;
  title: string;
  url: string;
  type: "page";
}

interface RawCdpTarget {
  id?: string;
  title?: string;
  url?: string;
  type?: string;
}

export function normalizeCdpHttpBase(cdpUrl: string): string {
  return cdpUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/^ws:/i, "http:")
    .replace(/^wss:/i, "https:")
    .replace(/\/devtools\/.*$/i, "")
    .replace(/\/cdp$/i, "");
}

export async function listPageTargetsViaHttpCdp(
  cdpUrl: string,
  timeoutMs = 3000,
): Promise<HttpCdpPageTarget[]> {
  const endpoint = `${normalizeCdpHttpBase(cdpUrl)}/json/list`;
  const response = await fetch(endpoint, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: getHeadersWithAuth(endpoint),
  });
  if (!response.ok) {
    throw new Error(`CDP HTTP /json/list failed with status ${response.status}`);
  }

  const raw = (await response.json()) as RawCdpTarget[];
  if (!Array.isArray(raw)) {
    return [];
  }

  const pages: HttpCdpPageTarget[] = [];
  for (const target of raw) {
    const id = typeof target.id === "string" ? target.id.trim() : "";
    if (!id || target.type !== "page") {
      continue;
    }
    pages.push({
      targetId: id,
      title: typeof target.title === "string" ? target.title : "",
      url: typeof target.url === "string" ? target.url : "",
      type: "page",
    });
  }
  return pages;
}

export async function closeTargetViaHttpCdp(
  cdpUrl: string,
  targetId: string,
  timeoutMs = 3000,
): Promise<void> {
  const endpoint = `${normalizeCdpHttpBase(cdpUrl)}/json/close/${encodeURIComponent(targetId)}`;
  const response = await fetch(endpoint, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: getHeadersWithAuth(endpoint),
  });
  if (!response.ok) {
    throw new Error(`CDP HTTP /json/close/${targetId} failed with status ${response.status}`);
  }
}
