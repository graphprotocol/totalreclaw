/**
 * What a page may show for an error: a sentence written for it, and nothing
 * else. The text of the service, of the browser or of a library goes to the
 * console, and the page gets a code that the user can give us.
 */

/** An error whose message is a sentence written for the page. */
export class PageError extends Error {}

const codeSentence = (code: string) =>
  `Something went wrong. Try again in a moment. If it keeps happening, please tell us and give this code: ${code}.`;

/**
 * A request to the service that failed.
 * E1 the account, E2 reading memories, E3 registering, E4 the account address,
 * E5 saving a change, E6 where to save it. (E9 is anything unexpected.)
 */
export class ServiceError extends PageError {
  /** What the service said: for the console and for code, never for the page. */
  readonly detail: string;

  constructor(code: "E1" | "E2" | "E3" | "E4" | "E5" | "E6", detail: string) {
    super(codeSentence(code));
    this.detail = detail;
    console.error(`TotalReclaw: ${code}: ${detail.slice(0, 500)}`);
  }
}

/** A page asks at every render: each error is logged once. */
const loggedOnce = new WeakSet<object>();

/** The words for an error, wherever a page shows one. */
export function shownText(error: unknown): string {
  if (error instanceof PageError) return error.message;
  // The browser's passkey step, closed or timed out.
  if (error instanceof DOMException && error.name === "NotAllowedError") return "The passkey step was cancelled.";
  // `fetch` without a network: Chrome, Firefox and Safari word it like this.
  if (error instanceof TypeError && /fetch|network|load failed/i.test(error.message)) {
    return "We can’t reach TotalReclaw right now.";
  }
  if (typeof error !== "object" || error === null || !loggedOnce.has(error)) {
    if (typeof error === "object" && error !== null) loggedOnce.add(error);
    console.error("TotalReclaw: E9:", String(error).slice(0, 200));
  }
  return codeSentence("E9");
}
