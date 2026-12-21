/**
 * Recorded responses for `nativeDiscovery: fixtures` (G5, W2-07). In that mode the fetcher answers from this map, keyed by
 * the normalised URL (`new URL(url).href`), and never calls the network, in every environment including production. A URL
 * with no fixture is refused (`no_fixture`); a missing `robots.txt` fixture counts as a 404 (allowed).
 *
 * Fixture hosts end in `.fixture.test` (a reserved name, so a fixture URL can never reach a real site even in `live`).
 * Connector tickets add their recorded API answers here (W2-08 Companies House and onwards).
 */
export interface RecordedResponse {
  status: number;
  headers?: Record<string, string>;
  body: string;
}

const SITE = "https://acme-accounting.fixture.test";

export const NATIVE_FIXTURES: ReadonlyMap<string, RecordedResponse> = new Map<string, RecordedResponse>([
  [`${SITE}/robots.txt`, { status: 200, headers: { "content-type": "text/plain" }, body: "User-agent: *\nDisallow: /private\nCrawl-delay: 5\n" }],
  [`${SITE}/`, { status: 200, headers: { "content-type": "text/html" }, body: "<html><head><title>Acme Accounting</title></head><body><a href=\"/team\">Our team</a></body></html>" }],
  [`${SITE}/about`, { status: 301, headers: { location: "/team" }, body: "" }],
  [`${SITE}/team`, { status: 200, headers: { "content-type": "text/html" }, body: "<html><body><h1>Our team</h1><p>Jane Example, Managing Partner</p></body></html>" }],
  [`${SITE}/private/payroll`, { status: 200, headers: { "content-type": "text/html" }, body: "<html><body>never served: robots.txt disallows it</body></html>" }],
]);
