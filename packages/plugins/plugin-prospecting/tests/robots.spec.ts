/**
 * W2-07 (PAR-21558): robots.txt rules (RFC 9309) and the URL checks of every fetcher hop. Pure, no database.
 */
import { describe, expect, it } from "vitest";
import { isPathAllowed, parseRobots, robotsDecision } from "../src/robots.js";
import { checkTarget, FetchRefusedError, sourceForHost } from "../src/fetcher.js";

describe("robots.txt (RFC 9309)", () => {
  const text = [
    "User-agent: *",
    "Disallow: /private",
    "Allow: /private/open",
    "Disallow: /*.pdf$",
    "Crawl-delay: 2",
    "",
    "User-agent: otherbot",
    "Disallow: /",
  ].join("\n");

  it("Disallow refuses; the longest match wins; Allow wins a tie; * and $ work", () => {
    const rules = parseRobots(text);
    expect(isPathAllowed(rules, "/team")).toBe(true);
    expect(isPathAllowed(rules, "/private/payroll")).toBe(false);
    expect(isPathAllowed(rules, "/private/open/x")).toBe(true);
    expect(isPathAllowed(rules, "/files/a.pdf")).toBe(false);
    expect(isPathAllowed(rules, "/files/a.pdf?x=1")).toBe(true);
    expect(isPathAllowed(parseRobots("User-agent: *\nDisallow: /a\nAllow: /a\n"), "/a")).toBe(true);
    expect(isPathAllowed(parseRobots("User-agent: *\nDisallow: /\n"), "/robots.txt")).toBe(true);
    expect(isPathAllowed(parseRobots("User-agent: *\nDisallow:\n"), "/anything")).toBe(true);
  });

  it("Crawl-delay is read in seconds; the group naming our token beats *; groups are merged", () => {
    expect(parseRobots(text).crawlDelayMs).toBe(2000);
    const ours = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: PartnersInBizBot\nUser-agent: x\nDisallow: /admin\nCrawl-delay: 0.5\n");
    expect(isPathAllowed(ours, "/team")).toBe(true);
    expect(isPathAllowed(ours, "/admin")).toBe(false);
    expect(ours.crawlDelayMs).toBe(500);
    expect(parseRobots("# nothing for anyone\nUser-agent: otherbot\nDisallow: /\n").rules).toEqual([]);
  });

  it("2xx parses; 4xx allows everything; 5xx, 429 and a network error disallow everything", () => {
    expect(robotsDecision(200, "User-agent: *\nDisallow: /x\n", "/x")).toMatchObject({ allowed: false });
    expect(robotsDecision(404, null, "/x")).toMatchObject({ allowed: true });
    expect(robotsDecision(403, null, "/x")).toMatchObject({ allowed: true });
    expect(robotsDecision(500, null, "/x")).toMatchObject({ allowed: false });
    expect(robotsDecision(503, null, "/")).toMatchObject({ allowed: false });
    expect(robotsDecision(429, null, "/")).toMatchObject({ allowed: false });
    expect(robotsDecision(0, null, "/")).toMatchObject({ allowed: false });
  });
});

describe("hop URL checks", () => {
  const refused = (url: string, base?: string) => {
    try {
      checkTarget(url, base);
    } catch (error) {
      expect(error).toBeInstanceOf(FetchRefusedError);
      return (error as FetchRefusedError).code;
    }
    return null;
  };

  it("only the scheme's own port: 8080 and a swapped 443 are refused; :80 and :443 are the default", () => {
    expect(refused("http://site.test:8080/")).toBe("port");
    expect(refused("https://site.test:8443/")).toBe("port");
    expect(refused("http://site.test:443/")).toBe("port");
    expect(refused("/x", "https://site.test:8080/")).toBe("port");
    expect(checkTarget("http://site.test:80/a#frag").href).toBe("http://site.test/a");
    expect(checkTarget("https://site.test:443/").href).toBe("https://site.test/");
    expect(checkTarget("/team", "https://site.test/about").href).toBe("https://site.test/team");
  });

  it("scheme, credentials and IP literals (decimal, octal, hex, IPv6) are refused", () => {
    expect(refused("ftp://site.test/")).toBe("scheme");
    expect(refused("file:///etc/passwd")).toBe("scheme");
    expect(refused("https://u:p@site.test/")).toBe("credentials");
    for (const url of ["http://2130706433/", "http://0177.0.0.1/", "http://0x7f000001/", "http://127.1/", "http://93.184.216.34/", "http://[::1]/"]) expect(refused(url), url).toBe("ip_literal");
    expect(refused("not a url")).toBe("bad_url");
  });

  it("hosts map to their source on a label boundary", () => {
    expect(sourceForHost("www.linkedin.com")).toBe("native:linkedin");
    expect(sourceForHost("linkedin.com")).toBe("native:linkedin");
    expect(sourceForHost("notlinkedin.com")).toBeNull();
    expect(sourceForHost("api.company-information.service.gov.uk")).toBe("native:companies-house");
    expect(sourceForHost("m.facebook.com.")).toBe("native:social-network");
    expect(sourceForHost("acme-accounting.co.za")).toBeNull();
  });
});
