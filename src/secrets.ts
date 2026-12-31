/**
 * Keeps stored credentials out of results. Mimecast returns things like the account passphrase and
 * support code, so fields whose name says they hold a secret are hidden. A secret under an ordinary
 * name, or typed into free text, can't be recognised.
 */
const SECRET_FIELD = /(password|passwd|passphrase|secret|token|api_?key|private_?key|encryption_?key|credentials?|support_?code)$/i;
/** Paging tokens end in "token" too, but the model needs them. */
const PAGE_FIELD = /^(next|previous)?_?page_?token$/i;
const HIDDEN = "[hidden]";

export function hideSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(hideSecrets);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      const isValue = (typeof child === "string" && child !== "") || typeof child === "number";
      return [key, isValue && SECRET_FIELD.test(key) && !PAGE_FIELD.test(key) ? HIDDEN : hideSecrets(child)];
    })
  );
}
