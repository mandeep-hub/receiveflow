// Sets <meta name="referrer" content="no-referrer"> while a page is shown, so
// no request or link from it carries the page's address in a Referer header.
// Returns a function that puts back whatever policy was there before.
export function applyNoReferrerPolicy(
  doc: Pick<Document, "head" | "querySelector" | "createElement">,
): () => void {
  const existing = doc.querySelector<HTMLMetaElement>('meta[name="referrer"]');

  if (existing) {
    const previous = existing.content;
    existing.content = "no-referrer";
    return () => {
      existing.content = previous;
    };
  }

  const meta = doc.createElement("meta");
  meta.name = "referrer";
  meta.content = "no-referrer";
  doc.head.appendChild(meta);

  return () => meta.remove();
}
