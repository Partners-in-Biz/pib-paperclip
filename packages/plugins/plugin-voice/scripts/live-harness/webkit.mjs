// WebDriver (W3C, via an Appium XCUITest server) page for the live harness: iOS Safari on a Simulator or a real iPhone
// (PAR-16011, PAR-15051 M2). Same surface as cdp.mjs: evaluate, click, inject, navigate, close. No dependencies.
// Env: HARNESS_WD_URL (default http://127.0.0.1:4723), HARNESS_WD_CAPS (JSON, merged over the defaults),
// HARNESS_WD_SESSION (attach to an open session instead of making one), HARNESS_UDID, HARNESS_PLATFORM_VERSION.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function connectWebKit({ server = process.env.HARNESS_WD_URL ?? "http://127.0.0.1:4723", startUrl, capabilities = {} } = {}) {
  const base = server.replace(/\/$/, "");
  const raw = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.value?.error) throw new Error(`${method} ${path}: ${json.value?.error ?? res.status} ${String(json.value?.message ?? "").slice(0, 300)}`);
    return json.value;
  };

  let sessionId = process.env.HARNESS_WD_SESSION ?? null;
  const attached = sessionId !== null;
  if (!sessionId) {
    const caps = {
      platformName: "iOS", browserName: "Safari", "appium:automationName": "XCUITest",
      "appium:nativeWebTap": true, // clicks are real taps: the page gets user activation, which AudioContext needs
      "appium:noReset": true, "appium:newCommandTimeout": 7200, "appium:wdaLaunchTimeout": 300_000,
      "appium:webviewConnectTimeout": 60_000, "appium:webviewConnectRetries": 20, "appium:includeSafariInWebviews": true,
      ...(startUrl ? { "appium:safariInitialUrl": startUrl } : {}),
      ...(process.env.HARNESS_UDID ? { "appium:udid": process.env.HARNESS_UDID, "appium:deviceName": process.env.HARNESS_UDID } : {}),
      ...(process.env.HARNESS_PLATFORM_VERSION ? { "appium:platformVersion": process.env.HARNESS_PLATFORM_VERSION } : {}),
      ...(process.env.HARNESS_WD_CAPS ? JSON.parse(process.env.HARNESS_WD_CAPS) : {}), ...capabilities,
    };
    sessionId = (await raw("POST", "/session", { capabilities: { alwaysMatch: caps } })).sessionId;
  }
  const wd = (method, path, body) => raw(method, `/session/${sessionId}${path}`, body);
  await wd("POST", "/timeouts", { script: 600_000, pageLoad: 120_000, implicit: 0 });

  let injected = [];

  /** Evaluates an expression (awaiting a promise) and returns its JSON value; a page exception throws. */
  const evaluate = async (expression) => {
    const script = `var done = arguments[arguments.length - 1];
      Promise.resolve().then(function () { return (${expression}\n); })
        .then(function (v) { done({ ok: true, v: v === undefined ? null : v }); },
              function (e) { done({ ok: false, e: String((e && e.stack) || e) }); });`;
    const out = await wd("POST", "/execute/async", { script, args: [] });
    if (!out?.ok) throw new Error(`page: ${out?.e}`);
    return out.v;
  };

  /** Runs every injected script (fake-mic.js) in the current document. Idempotent: the scripts guard themselves. */
  const reinject = async () => {
    for (const source of injected) await wd("POST", "/execute/sync", { script: source, args: [] });
  };
  /** Safari has no add-script-on-new-document: the source is run now and again after every `navigate`. */
  const inject = async (source) => {
    injected.push(source);
    await reinject();
  };

  const navigate = async (url) => {
    await wd("POST", "/url", { url });
    for (let i = 0; i < 120 && (await evaluate("document.readyState")) !== "complete"; i += 1) await sleep(500);
    await reinject();
  };

  const find = async (selector) => {
    const el = await wd("POST", "/element", { using: "css selector", value: selector });
    return Object.values(el)[0];
  };
  /** A real tap (native web tap) at the centre of the first element matching `selector`. */
  const click = async (selector) => {
    await evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: "center" })`);
    await wd("POST", `/element/${await find(selector)}/click`, {});
  };
  const type = async (selector, text) => {
    const id = await find(selector);
    await wd("POST", `/element/${id}/clear`, {});
    try { await wd("POST", `/element/${id}/value`, { text }); }
    catch (e) { throw new Error(String(e.message).split(text).join("<typed text>")); } // the QA password must never reach a log
  };
  const screenshot = async () => Buffer.from(await wd("GET", "/screenshot"), "base64");
  const close = async () => {
    if (!attached) await raw("DELETE", `/session/${sessionId}`).catch(() => {});
  };
  return { send: () => { throw new Error("webkit driver has no CDP send"); }, evaluate, click, type, inject, navigate, screenshot, close, sessionId };
}
