/** Paging and result shapes. Mimecast has two API styles, and both are turned into a Page here. */
import type { Account } from "./accounts.js";
import { failureText } from "./client.js";

export interface Page {
  items: unknown[];
  nextPageToken?: string;
  total?: number;
}

interface Envelope {
  meta?: { pagination?: { next?: string; totalCount?: number }; nextPage?: string | null; count?: number; totalCount?: number };
  data?: unknown[];
  fail?: unknown[];
}

/**
 * Calls an endpoint in the older style: POST with { data: [...] }, answering HTTP 200 even when it
 * failed, with the reason under "fail".
 */
export async function legacyCall(
  account: Account,
  path: string,
  data?: Record<string, unknown>,
  options: { pageSize?: number; pageToken?: string; write?: boolean } = {}
): Promise<Envelope & { data: unknown[] }> {
  const { pageSize, pageToken, write } = options;
  const result = await account.request<Envelope>({
    method: "POST",
    path,
    body: {
      ...(pageSize ? { meta: { pagination: { pageSize, ...(pageToken ? { pageToken } : {}) } } } : {}),
      data: data ? [defined(data)] : []
    },
    write
  });
  if (result?.fail?.length) {
    const reason = failureText(result.fail) || "no reason given";
    const some = write && result.data?.length ? " Part of it may have been done, so check before trying again." : "";
    throw new Error(`Mimecast couldn't do this: ${reason}.${some}`);
  }
  return { ...result, data: Array.isArray(result?.data) ? result.data : [] };
}

/** One page from an older-style endpoint. `key` names the list inside each data entry, if it has one. */
export async function legacyList(
  account: Account,
  path: string,
  data: Record<string, unknown> | undefined,
  key: string | undefined,
  paging: { page_size: number; page_token?: string }
): Promise<Page> {
  const result = await legacyCall(account, path, data, { pageSize: paging.page_size, pageToken: paging.page_token });
  const items = key ? result.data.flatMap(entry => ((entry as Record<string, unknown[]> | null)?.[key] ?? []) as unknown[]) : result.data;
  return { items, nextPageToken: result.meta?.pagination?.next || undefined, total: result.meta?.pagination?.totalCount };
}

/** One page from a newer-style endpoint: GET with paging in the query. */
export async function restList(
  account: Account,
  path: string,
  key: string,
  query: Record<string, unknown>,
  paging: { page_size: number; page_token?: string }
): Promise<Page> {
  const result = await account.request<Record<string, unknown>>({
    path,
    query: { ...query, pageSize: paging.page_size, pageToken: paging.page_token }
  });
  return pageFrom(result, key);
}

export function pageFrom(result: Record<string, unknown> | null, key: string): Page {
  const items = result?.[key];
  if (!Array.isArray(items)) throw new Error(`Mimecast's answer has no "${key}" list, so it can't be read.`);
  const meta = (result as Envelope).meta;
  return {
    items,
    nextPageToken: meta?.pagination?.next || meta?.nextPage || (result?.["@nextPage"] as string | undefined) || undefined,
    total: meta?.totalCount ?? meta?.count ?? meta?.pagination?.totalCount
  };
}

/** Leaves out arguments that weren't given. */
export const defined = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0)));
