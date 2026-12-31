import { shownText } from "../lib/pageError";

/** A read that failed says so: it must never look like an empty vault. */
export function LoadError({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" className="mt-8 text-sm text-clay-deep">
      Couldn’t load your vault: {shownText(error)}
    </p>
  );
}
