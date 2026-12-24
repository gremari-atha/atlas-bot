import type { Page } from "playwright-core";
import { FETCH_ORDER_PAGE_SIZE } from "../constants.js";

export interface FetchFailure {
  ok: false;
  stage: string;
  error: string;
  status?: number;
  code?: string;
}

export interface FetchSwitchSuccess {
  ok: true;
  shopId: string;
  username: string;
}

export type FetchSwitchResult = FetchSwitchSuccess | FetchFailure;

export interface FetchOrdersSuccess {
  ok: true;
  orderIds: string[];
}

export type FetchOrdersResult = FetchOrdersSuccess | FetchFailure;

export function isZeroApiCode(value: unknown): boolean {
  if (typeof value === "number") return value === 0;
  if (typeof value === "string") return value.trim() === "0";
  return false;
}

/**
 * Switch the active Shopee shop entirely through page-context fetch calls.
 * The returned result never contains the signature, URL, or session tokens.
 */
export async function fetchSwitchShop(
  page: Page,
  shopId: number,
  expectedUsername: string,
): Promise<FetchSwitchResult> {
  return page.evaluate(
    async ({ shopId, expectedUsername }) => {
      const g = globalThis as any;
      const zero = (value: unknown) =>
        typeof value === "number"
          ? value === 0
          : typeof value === "string" && value.trim() === "0";
      const safeMessage = (payload: any, res: any) => {
        const apiMessage =
          typeof payload?.message === "string"
            ? payload.message
            : typeof payload?.user_message === "string"
              ? payload.user_message
              : "";
        if (apiMessage) return apiMessage.slice(0, 200);
        if (!payload) return `respons non-JSON (HTTP ${res.status})`;
        return `permintaan gagal (HTTP ${res.status})`;
      };
      const readJson = async (res: any) => {
        const text = await res.text();
        try {
          return JSON.parse(text);
        } catch {
          return null;
        }
      };

      try {
        const sigRes = await g.fetch(
          `/api/selleraccount/subaccount/get_sig/?target_shop_id=${encodeURIComponent(String(shopId))}`,
          {
            credentials: "include",
            headers: { accept: "application/json, text/plain, */*" },
          },
        );
        const sigJson = await readJson(sigRes);
        const sigCode =
          sigJson && "code" in sigJson ? sigJson.code : sigJson?.errcode;
        if (!sigRes.ok || !sigJson || !zero(sigCode)) {
          return {
            ok: false,
            stage: "get_sig",
            status: sigRes.status,
            code: sigCode !== undefined ? String(sigCode) : undefined,
            error: safeMessage(sigJson, sigRes),
          };
        }
        if (typeof sigJson.url !== "string") {
          return {
            ok: false,
            stage: "get_sig",
            status: sigRes.status,
            error: "url signature tidak tersedia",
          };
        }
        let sig: string | null = null;
        try {
          sig = new URL(sigJson.url).searchParams.get("sig");
        } catch {
          sig = null;
        }
        if (!sig) {
          return {
            ok: false,
            stage: "get_sig",
            status: sigRes.status,
            error: "query signature tidak valid",
          };
        }

        const loginRes = await g.fetch("/api/account/sc/login/sig/", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json;charset=UTF-8",
            accept: "application/json, text/plain, */*",
          },
          body: JSON.stringify({ sig }),
        });
        const loginJson = await readJson(loginRes);
        if (!loginRes.ok || !loginJson || !zero(loginJson.errcode)) {
          return {
            ok: false,
            stage: "login_sig",
            status: loginRes.status,
            code:
              loginJson && "errcode" in loginJson
                ? String(loginJson.errcode)
                : undefined,
            error: safeMessage(loginJson, loginRes),
          };
        }
        if (String(loginJson.shopid ?? "") !== String(shopId)) {
          return {
            ok: false,
            stage: "login_sig",
            status: loginRes.status,
            error: "shopid aktif tidak cocok dengan target",
          };
        }
        const username = String(loginJson.username ?? "").trim();
        if (username !== expectedUsername) {
          return {
            ok: false,
            stage: "login_sig",
            status: loginRes.status,
            error: "username toko aktif tidak cocok dengan target",
          };
        }
        return {
          ok: true,
          shopId: String(shopId),
          username,
        };
      } catch (error: any) {
        return {
          ok: false,
          stage: "network",
          error: String(error?.message ?? error ?? "fetch error").slice(0, 200),
        };
      }
    },
    { shopId, expectedUsername },
  ) as unknown as FetchSwitchResult;
}

/**
 * Fetch all to-ship order ids for the currently active shop via page-context
 * fetch. Pagination is followed until every reported order is collected.
 */
export async function fetchToShipOrderIds(
  page: Page,
): Promise<FetchOrdersResult> {
  return page.evaluate(
    async ({ pageSize }) => {
      const g = globalThis as any;
      const zero = (value: unknown) =>
        typeof value === "number"
          ? value === 0
          : typeof value === "string" && value.trim() === "0";
      const readJson = async (res: any) => {
        const text = await res.text();
        try {
          return JSON.parse(text);
        } catch {
          return null;
        }
      };
      const safeMessage = (payload: any, res: any) => {
        const apiMessage =
          typeof payload?.message === "string"
            ? payload.message
            : typeof payload?.user_message === "string"
              ? payload.user_message
              : "";
        if (apiMessage) return apiMessage.slice(0, 200);
        if (!payload) return `respons non-JSON (HTTP ${res.status})`;
        return `permintaan gagal (HTTP ${res.status})`;
      };

      try {
        const orderIds: string[] = [];
        const seen = new Set<string>();
        const maxPages = 500;
        let pageNumber = 1;
        while (pageNumber <= maxPages) {
          const body = {
            order_list_tab: 300,
            entity_type: 1,
            pagination: {
              from_page_number: pageNumber,
              page_number: pageNumber,
              page_size: pageSize,
            },
            filter: {
              order_to_ship_status: 1,
              fulfillment_type: 0,
              is_drop_off: 0,
              action_filter: 0,
              fulfillment_source: 0,
            },
            sort: { sort_type: 1, ascending: true },
          };
          const res = await g.fetch("/api/v3/order/search_order_list_index", {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json;charset=UTF-8",
              accept: "application/json, text/plain, */*",
            },
            body: JSON.stringify(body),
          });
          const json = await readJson(res);
          const responseCode =
            json && "code" in json ? json.code : json?.errcode;
          if (!res.ok || !json || !zero(responseCode)) {
            return {
              ok: false,
              stage: pageNumber === 1 ? "order_list" : "order_list_page",
              status: res.status,
              code:
                responseCode !== undefined ? String(responseCode) : undefined,
              error: safeMessage(json, res),
            };
          }
          const list = Array.isArray(json.data?.index_list)
            ? json.data.index_list
            : [];
          let added = 0;
          for (const item of list) {
            const orderId =
              item && item.order_id !== undefined && item.order_id !== null
                ? String(item.order_id).trim()
                : "";
            if (!orderId || seen.has(orderId)) continue;
            seen.add(orderId);
            orderIds.push(orderId);
            added++;
          }
          const totalRaw = Number(json.data?.pagination?.total);
          const total = Number.isFinite(totalRaw) ? totalRaw : null;
          const responsePageSizeRaw = Number(json.data?.pagination?.page_size);
          const responsePageSize =
            Number.isFinite(responsePageSizeRaw) && responsePageSizeRaw > 0
              ? responsePageSizeRaw
              : pageSize;
          if (!list.length || added === 0) break;
          if (total !== null && orderIds.length >= total) break;
          if (list.length < responsePageSize) break;
          pageNumber++;
        }
        return { ok: true, orderIds };
      } catch (error: any) {
        return {
          ok: false,
          stage: "network",
          error: String(error?.message ?? error ?? "fetch error").slice(0, 200),
        };
      }
    },
    { pageSize: FETCH_ORDER_PAGE_SIZE },
  ) as unknown as FetchOrdersResult;
}
