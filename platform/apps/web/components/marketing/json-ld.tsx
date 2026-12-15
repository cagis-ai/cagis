import { serializeJsonLd } from "@/lib/structured-data";

// JSON-LD structured data, rendered on the SERVER so it is in the HTML every crawler receives. (It used to
// be appended to <head> from a client effect, which only JavaScript-rendering crawlers ever saw — Bing,
// link unfurlers, and most AI search fetchers read the raw HTML and got nothing.)
//
// The payload is passed as a plain string child. React's server renderer writes a <script>'s string child
// through verbatim — it does not HTML-entity-escape it the way it does other text — so the JSON stays
// valid without the raw-HTML-injection prop. serializeJsonLd escapes "<", so no value can end the element.
export function JsonLd({ data }: { data: object }) {
  return <script type="application/ld+json">{serializeJsonLd(data)}</script>;
}
