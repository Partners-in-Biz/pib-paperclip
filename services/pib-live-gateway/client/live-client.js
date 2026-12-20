/* pib-live client (PAR-21271). Injected into every proxied HTML page and served same-origin
 * from /__live/client.js. The gateway puts `globalThis.__PIB_LIVE_CONFIG__ = {parentOrigin}`
 * in front of this file. Plain script, no dependencies, never writes HTML: everything we post or
 * draw is text. Tests run it in a vm with a fake window and read the internals from
 * `globalThis.__PIB_LIVE_EXPORT__` (an object the test provides; absent in production).
 */
(function (root) {
  "use strict";

  var FIELD_MAX = 200;
  var DEBOUNCE_MS = 1000;
  var MIN_RELOAD_GAP_MS = 3000;
  var MAX_ELEMENTS = 2000;
  var MAX_CHANGES = 50;
  var STORE_KEY = "__pib_live_sig";
  var TYPES_IN = { "pib-live:file-changed": 1, "pib-live:pin-mode": 1 };

  /** Text only: coerce, drop control chars, cap at 200. Never parsed as HTML anywhere. */
  function cap(value, max) {
    var s = value === undefined || value === null ? "" : String(value);
    s = s.replace(/[\u0000-\u001f\u007f]/g, " ");
    return s.length > (max || FIELD_MAX) ? s.slice(0, max || FIELD_MAX) : s;
  }

  function hash(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
  }

  /** Own text of an element (direct text nodes only), so a parent does not change with a child. */
  function ownText(el) {
    var out = "";
    var nodes = el.childNodes || [];
    for (var i = 0; i < nodes.length; i++) if (nodes[i].nodeType === 3) out += nodes[i].nodeValue;
    return out.replace(/\s+/g, " ").trim();
  }

  function selectorFor(el) {
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && parts.length < 8) {
      var tag = String(node.tagName || "").toLowerCase();
      if (!tag) break;
      if (tag === "html" || tag === "body") {
        parts.unshift(tag);
        break;
      }
      var part = tag;
      if (node.id) {
        parts.unshift(part + "#" + node.id);
        break;
      }
      var parent = node.parentElement;
      if (parent) {
        var same = 0;
        var index = 0;
        var kids = parent.children || [];
        for (var i = 0; i < kids.length; i++) {
          if (kids[i].tagName === node.tagName) {
            same++;
            if (kids[i] === node) index = same;
          }
        }
        if (same > 1) part += ":nth-of-type(" + index + ")";
      }
      parts.unshift(part);
      node = parent;
    }
    return cap(parts.join(" > "));
  }

  function rectOf(el) {
    var r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  }

  /** Wave 1 signature: per element, a hash of its own text plus its rounded box. */
  function signature(elements) {
    var sig = {};
    var n = Math.min(elements.length, MAX_ELEMENTS);
    for (var i = 0; i < n; i++) {
      var el = elements[i];
      var r = rectOf(el);
      sig[selectorFor(el)] = hash(ownText(el)) + ":" + r.x + "," + r.y + "," + r.w + "," + r.h;
    }
    return sig;
  }

  /** Keys that are new or whose value changed. Removed elements are not reported. */
  function diff(prev, next) {
    var changed = [];
    for (var key in next) {
      if (Object.prototype.hasOwnProperty.call(next, key) && prev[key] !== next[key]) changed.push(key);
    }
    return changed;
  }

  /**
   * File change -> trailing debounce (1 s) -> at most one reload per 3 s.
   * `env` supplies now(), setTimeout, clearTimeout, reload() so tests control time.
   */
  function createReloadScheduler(env) {
    var timer = null;
    var lastReload = -Infinity;
    function fire() {
      timer = null;
      var wait = lastReload + MIN_RELOAD_GAP_MS - env.now();
      if (wait > 0) {
        timer = env.setTimeout(fire, wait);
        return;
      }
      lastReload = env.now();
      env.reload();
    }
    return {
      fileChanged: function () {
        if (timer !== null) env.clearTimeout(timer);
        timer = env.setTimeout(fire, DEBOUNCE_MS);
      },
    };
  }

  function isTrustedMessage(event, parentOrigin, parentWindow) {
    return !!event && !!parentOrigin && event.origin === parentOrigin && event.source === parentWindow;
  }

  function init(win, cfg, exp) {
    var doc = win.document;
    var parentOrigin = cfg && typeof cfg.parentOrigin === "string" ? cfg.parentOrigin : "";
    var post = function (payload) {
      if (!parentOrigin || win.parent === win) return;
      win.parent.postMessage(payload, parentOrigin); // exact target origin, never "*"
    };
    var pinOn = false;
    var overlay = null;
    var lastHover = null;

    var scheduler = createReloadScheduler({
      now: function () {
        return Date.now();
      },
      setTimeout: function (f, ms) {
        return win.setTimeout(f, ms);
      },
      clearTimeout: function (t) {
        win.clearTimeout(t);
      },
      reload: function () {
        win.location.reload();
      },
    });

    function snapshot() {
      return signature(doc.body ? doc.body.querySelectorAll("*") : []);
    }

    function reportChanges() {
      var next = snapshot();
      var prev = null;
      try {
        prev = JSON.parse(win.sessionStorage.getItem(STORE_KEY) || "null");
        win.sessionStorage.setItem(STORE_KEY, JSON.stringify(next));
      } catch (e) {
        /* storage blocked: no baseline, nothing to report */
      }
      if (!prev) return;
      var changed = diff(prev, next).slice(0, MAX_CHANGES);
      if (changed.length) post({ type: "pib-live:changed", changed: changed.map(function (s) { return cap(s); }), url: cap(win.location.href), at: Date.now() });
    }

    // Vite/Storybook HMR changes the DOM without a reload: diff after a quiet second.
    var obsTimer = null;
    if (typeof win.MutationObserver === "function" && doc.documentElement) {
      new win.MutationObserver(function () {
        if (obsTimer !== null) win.clearTimeout(obsTimer);
        obsTimer = win.setTimeout(function () {
          obsTimer = null;
          reportChanges();
        }, DEBOUNCE_MS);
      }).observe(doc.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
    }

    function pinHandler(e) {
      if (!pinOn) return;
      e.preventDefault();
      e.stopPropagation();
      var el = e.target;
      if (!el || el.nodeType !== 1) return;
      var r = rectOf(el);
      post({
        type: "pib-live:pin",
        selector: selectorFor(el),
        rect: r,
        url: cap(win.location.href),
        viewport: { w: Math.round(win.innerWidth), h: Math.round(win.innerHeight) },
      });
      setPin(false);
    }
    function hoverHandler(e) {
      if (!pinOn || !overlay || !e.target || e.target.nodeType !== 1) return;
      lastHover = e.target;
      var r = rectOf(lastHover);
      overlay.style.left = r.x + "px";
      overlay.style.top = r.y + "px";
      overlay.style.width = r.w + "px";
      overlay.style.height = r.h + "px";
      overlay.style.display = "block";
    }
    function keyHandler(e) {
      if (pinOn && e.key === "Escape") setPin(false);
    }
    function setPin(on) {
      pinOn = !!on;
      if (pinOn && !overlay) {
        overlay = doc.createElement("div");
        overlay.setAttribute("data-pib-live", "pin-overlay");
        overlay.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;outline:2px solid #f59e0b;background:rgba(245,158,11,.15);display:none";
        doc.documentElement.appendChild(overlay);
      }
      if (overlay) overlay.style.display = "none";
      if (doc.documentElement) doc.documentElement.style.cursor = pinOn ? "crosshair" : "";
    }
    doc.addEventListener("click", pinHandler, true);
    doc.addEventListener("mouseover", hoverHandler, true);
    doc.addEventListener("keydown", keyHandler, true);

    function onMessage(event) {
      if (!isTrustedMessage(event, parentOrigin, win.parent)) return;
      var data = event.data;
      if (!data || typeof data !== "object" || typeof data.type !== "string" || !TYPES_IN[data.type]) return;
      if (data.type === "pib-live:file-changed") scheduler.fileChanged();
      else if (data.type === "pib-live:pin-mode") setPin(data.on === true);
    }
    win.addEventListener("message", onMessage);

    reportChanges(); // baseline, and the diff across a reload
    post({ type: "pib-live:ready", url: cap(win.location.href) });

    if (exp) {
      exp.onMessage = onMessage;
      exp.setPin = setPin;
      exp.reportChanges = reportChanges;
    }
  }

  var exp = root.__PIB_LIVE_EXPORT__;
  if (exp && typeof exp === "object") {
    exp.cap = cap;
    exp.hash = hash;
    exp.signature = signature;
    exp.diff = diff;
    exp.selectorFor = selectorFor;
    exp.createReloadScheduler = createReloadScheduler;
    exp.isTrustedMessage = isTrustedMessage;
    exp.init = init;
  }
  if (root.window === root && root.document && !(exp && exp.noAutoInit)) {
    var start = function () {
      init(root, root.__PIB_LIVE_CONFIG__, exp);
    };
    if (root.document.readyState === "loading") root.document.addEventListener("DOMContentLoaded", start);
    else start();
  }
})(globalThis);
