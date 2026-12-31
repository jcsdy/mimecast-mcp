/**
 * Works out which Mimecast account a request is for, and makes sure it really runs there.
 *
 * With a partner credential, one header decides whose data comes back. If Mimecast ignored it, the
 * partner's own data would come back looking like the customer's. So before the first request to a
 * customer (and again every 30 minutes) the server asks Mimecast which account it is on, and
 * refuses to go on if the answer isn't that customer.
 */
import { config, partnerConfigured } from "../config.js";
import { log } from "../log.js";
import { apiRequest, MimecastApiError, type ApiRequest, type Credential } from "./client.js";

export interface Customer {
  name: string;
  accountCode: string;
  /** "partner": through the partner credential. "own-key": from the customers file. "self": the partner's own account. */
  access: "partner" | "own-key" | "self";
  details?: Record<string, unknown>;
}

export interface Account extends Customer {
  request: <T = unknown>(request: ApiRequest) => Promise<T | null>;
}

type Codes = Record<string, string | undefined>;
interface WhoAmI {
  type?: string;
  "account-codes"?: Codes;
  "home-account"?: Codes;
}

const partner: Credential | undefined = partnerConfigured
  ? { clientId: config.clientId!, clientSecret: config.clientSecret! }
  : undefined;

export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** The account codes in a whoami block. "lead" only names one of the others. */
const codesOf = (codes?: Codes) =>
  Object.entries(codes ?? {}).flatMap(([key, code]) => (key !== "lead" && typeof code === "string" && code ? [code] : []));
const leadOf = (codes?: Codes) => (codes?.lead ? codes[codes.lead] : undefined) ?? codesOf(codes)[0];

const NOT_CONFIGURED =
  "Mimecast credentials are missing. Set MIMECAST_CLIENT_ID and MIMECAST_CLIENT_SECRET, or MIMECAST_CUSTOMERS_FILE, and restart the server.";

// ---- Customer list ----

const LIST_TTL_MS = 10 * 60_000;
const MAX_PAGES = 100;
let cached: { customers: Customer[]; expiresAt: number } | undefined;

interface CustomerPage {
  customers?: (Record<string, unknown> & { accountCode?: string; accountName?: string })[];
  meta?: { nextPage?: string };
}

async function partnerCustomers(credential: Credential, signal?: AbortSignal): Promise<Customer[]> {
  const found: Customer[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await apiRequest<CustomerPage>(credential, { path: "/partner/v1/customers", query: { pageToken }, signal });
    if (!Array.isArray(result?.customers)) throw new Error("Mimecast didn't return a customer list.");
    for (const { accountCode, accountName, ...details } of result.customers) {
      if (accountCode) found.push({ name: accountName?.trim() || accountCode, accountCode, access: "partner", details });
    }
    const next = result.meta?.nextPage;
    if (!next || next === pageToken) return found;
    pageToken = next;
  }
  throw new Error("Mimecast's customer list didn't end, so it can't be trusted to be complete.");
}

export async function listCustomers(signal?: AbortSignal, refresh = false): Promise<Customer[]> {
  if (!partner && config.customers.length === 0) throw new Error(NOT_CONFIGURED);
  if (cached && !refresh && cached.expiresAt > Date.now()) return cached.customers;
  const own: Customer[] = config.customers.map(({ name, accountCode }) => ({ name, accountCode, access: "own-key" }));
  const customers = [...own];
  if (partner) {
    const me = await apiRequest<WhoAmI>(partner, { path: "/identity/whoami", signal });
    const code = leadOf(me?.["account-codes"]);
    if (code) customers.push({ name: "Our own Mimecast account", accountCode: code, access: "self" });
    // A customer with its own key uses that one
    const taken = (c: Customer) => customers.some(o => same(o.accountCode, c.accountCode));
    customers.push(...(await partnerCustomers(partner, signal)).filter(c => !taken(c)));
  }
  cached = { customers, expiresAt: Date.now() + LIST_TTL_MS };
  return customers;
}

/**
 * Finds the customer meant by a name or account code. Part of a name is enough for reading if only
 * one customer fits; a change needs the exact name or code.
 */
function match(customers: Customer[], wanted: string, exact: boolean): Customer | undefined {
  const byCode = customers.find(c => same(c.accountCode, wanted));
  if (byCode) return byCode;
  let found = customers.filter(c => same(c.name, wanted));
  if (found.length === 0) {
    found = customers.filter(c => c.name.toLowerCase().includes(wanted.toLowerCase()));
    if (exact && found.length > 0) {
      throw new Error(
        `No customer is called exactly "${wanted}". Close matches: ${describe(found)}. Nothing was changed. Check with the user, then use the account code.`
      );
    }
  }
  if (found.length > 1) throw new Error(`"${wanted}" matches ${found.length} customers: ${describe(found)}. Use the account code of the right one.`);
  return found[0];
}

const describe = (customers: Customer[]) =>
  customers
    .slice(0, 10)
    .map(c => `${c.name} (${c.accountCode})`)
    .join(", ") + (customers.length > 10 ? ", …" : "");

// ---- Checking that requests reach the right account ----

const CHECK_TTL_MS = 30 * 60_000;
const checked = new Map<string, number>();

export class WrongAccountError extends Error {}

async function verify(customer: Customer, credential: Credential, header: string | undefined, signal?: AbortSignal): Promise<void> {
  const key = `${credential.clientId}|${customer.accountCode.toLowerCase()}`;
  if ((checked.get(key) ?? 0) > Date.now()) return;

  const me = await apiRequest<WhoAmI>(credential, { path: "/identity/whoami", signal }, header);
  const codes = codesOf(me?.["account-codes"]);
  if (!codes.some(code => same(code, customer.accountCode))) {
    throw new WrongAccountError(
      `Stopped: asked Mimecast for ${customer.name} (${customer.accountCode}) but it answered for ${codes.join(", ") || "an unknown account"}. Nothing was read or changed. Tell the user.`
    );
  }

  // whoami reads the account from a differently named header than the data endpoints do, so ask one of those too
  if (header) {
    const home = codesOf(me?.["home-account"]).filter(code => !codes.some(c => same(c, code)));
    try {
      const result = await apiRequest<{ data?: { accountCode?: string }[] }>(
        credential,
        { method: "POST", path: "/api/account/get-account", body: { data: [] }, signal },
        header
      );
      const actual = result?.data?.[0]?.accountCode;
      if (actual && home.some(code => same(code, actual))) {
        throw new WrongAccountError(
          `Stopped: asked Mimecast for ${customer.name} (${customer.accountCode}) but it returned your own account's data (${actual}). Nothing else was read or changed. Tell the user.`
        );
      }
      if (!actual) log.warn("Mimecast didn't name the account in get-account", { customer: customer.accountCode });
    } catch (error) {
      // No permission, or an account type without this endpoint: whoami's answer stands
      if (!(error instanceof MimecastApiError)) throw error;
      log.warn("Could not double-check the account with get-account", { customer: customer.accountCode, status: error.status });
    }
  }
  checked.set(key, Date.now() + CHECK_TTL_MS);
}

/** Resolves `wanted` to one customer and returns a client that is tied to that account. */
export async function openAccount(wanted: string, options: { exact?: boolean; signal?: AbortSignal } = {}): Promise<Account> {
  const { exact = false, signal } = options;
  let customer = match(await listCustomers(signal), wanted, exact);
  // It may have been added since the list was read
  customer ??= match(await listCustomers(signal, true), wanted, exact);
  if (!customer) throw new Error(`No customer matches "${wanted}". See mimecast_list_customers.`);

  const own = customer.access === "own-key" ? config.customers.find(c => same(c.accountCode, customer.accountCode)) : undefined;
  const credential = own ?? partner;
  if (!credential) throw new Error(NOT_CONFIGURED);
  const header = customer.access === "partner" ? customer.accountCode : undefined;
  await verify(customer, credential, header, signal);
  return { ...customer, request: request => apiRequest(credential, { signal, ...request }, header) };
}
