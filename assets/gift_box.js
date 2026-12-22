/* Gift Box Builder: the customer picks N items from a collection, and BUY NOW adds ONE wrapper (service) product
   to the cart with the picks written into its two custom fields, then opens checkout.
   Settings arrive as data-* attributes on [data-gbb]. Storefront endpoints only: no admin API or token.

   Parts, in order:
     constants · helpers
     ERRORS         every failure the block knows: what the shopper sees and what the store owner must fix
     requests       getJson, collections, wrapper product, cart (both storefront engines)
     product data   turns Zoho JSON into cards
     readConfig     settings from the data-* attributes
     applyColours   colour settings, with readable text on every background
     createStore    products, selection and page (never touches the page)
     createView     draws the store: loading, error or ready (grid or slider), counter, box bar
     loadSetup      loads products, the wrapper and its custom fields; rejects with a GiftBoxError
     createCheckout validates the picks and adds the box to the cart
     init / boot    connects the parts for one block

   States (store.state): "loading" -> "ready" | "error". A setup error is never shown as a working box:
   if anything needed for checkout could not be verified, the products are not offered. */
(function () {
  "use strict";

  /* ---------- Constants ---------- */
  var MIN_PICK = 2, MAX_PICK = 10;
  var WRAPPER_COLLECTION = "all-products";   // the wrapper product is always looked up here
  var API_PER_PAGE = 100;                    // products per request (the display page size is separate)
  var MAX_PAGES = 50;
  var GET_TIMEOUT = 30000;                   // ms before a request counts as failed
  var SLOW_AFTER = 6000;                     // ms before the loader says it is still working
  var FIELD_MAX = 255;                       // single-line custom field length
  // The two custom fields installed by the Sigma extension: matched by API name, then by label.
  var FIELDS = {
    display: { api: "cf__in_mwg9qdz_product_details", label: "Product Details" },
    data: { api: "cf__in_mwg9qdz_product_details_data", label: "Product Details Data" }
  };
  var OLD_ENGINE_RETRY_CODES = [-1, 1002, 253916];   // stale Buy Now cart: retry once with a fresh one
  var IN_EDITOR = window.self !== window.top;
  var PLACEHOLDER_IMG = "data:image/svg+xml;utf8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#f1f1f1"/>' +
    '<path d="M30 66l14-18 10 12 7-8 9 14z" fill="#cfcfcf"/><circle cx="62" cy="38" r="6" fill="#cfcfcf"/></svg>');
  var ARROW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>';

  /* ---------- Helpers ---------- */
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  // Setting values: a block added before a setting existed can hold "[object Object]".
  function clean(v) { v = String(v == null ? "" : v).trim(); return v === "[object Object]" ? "" : v; }
  function norm(s) { return String(s || "").replace(/\s+/g, " ").trim().toLowerCase(); }
  function clamp(n, lo, hi, dflt) { n = parseInt(n, 10); return isNaN(n) ? dflt : Math.min(hi, Math.max(lo, n)); }
  function all(root, sel) { return Array.prototype.slice.call(root.querySelectorAll(sel)); }
  function getCookie(n) {
    var m = new RegExp("(?:^|; )" + n + "=([^;]*)").exec(document.cookie);
    return m ? decodeURIComponent(m[1]) : null;
  }
  function setCookie(n, v, days) {
    document.cookie = n + "=" + v + ";expires=" + new Date(Date.now() + days * 864e5).toUTCString() + ";domain=" + document.domain + ";path=/";
  }
  function delCookie(n) { document.cookie = n + "=;expires=Thu, 01-Jan-70 00:00:01 GMT;domain=" + document.domain + ";path=/;"; }
  // Zoho sends some ids as bare 19-digit numbers, which JavaScript would round. Quote them first so ids stay exact.
  function parseJson(t) { return t ? JSON.parse(t.replace(/([:\[,]\s*)(\d{16,})(?=\s*[,}\]])/g, '$1"$2"')) : {}; }
  function log(level, msg, extra) { if (window.console && console[level]) console[level]("[GiftBox] " + msg, extra === undefined ? "" : extra); }

  /* ---------- Errors: one table, one error type ---------- */
  // shop:  shown to customers ({x} is replaced by the detail).
  // setup: what the store owner must fix; logged to the console and shown inside the theme editor.
  // retry: true when trying again can help (network trouble), false when the store setup must change.
  var NOT_READY = "This gift box is not available right now. Please contact the store.";
  var ERRORS = {
    NOT_CONFIGURED:        { shop: NOT_READY, retry: false, setup: 'Fill in "Collection URL name" and "Wrapper (service) product name" in the block settings.' },
    COLLECTION_NOT_FOUND:  { shop: NOT_READY, retry: false, setup: 'The collection "{x}" was not found. Check its URL name in the block settings.' },
    COLLECTION_FAILED:     { shop: "We couldn't load the products ({x}).", retry: true, setup: "The products collection could not be read: {x}." },
    COLLECTION_EMPTY:      { shop: "No products are available for this gift box right now.", retry: false, setup: 'The "{x}" collection has no products in stock that can be listed.' },
    WRAPPER_FAILED:        { shop: "We couldn't load the gift box ({x}).", retry: true, setup: 'The "' + WRAPPER_COLLECTION + '" collection could not be read to find the wrapper product.' },
    WRAPPER_NOT_FOUND:     { shop: NOT_READY, retry: false, setup: 'No active product named "{x}" was found in the "' + WRAPPER_COLLECTION + '" collection. The name must match the product exactly.' },
    WRAPPER_DETAIL_FAILED: { shop: "We couldn't load the gift box ({x}).", retry: true, setup: "The wrapper product page could not be read, so its custom fields could not be checked." },
    FIELD_MISSING:         { shop: NOT_READY, retry: false, setup: 'The wrapper product has no "{x}" custom field. Install or enable the extension custom fields.' },
    FIELD_NOT_EDITABLE:    { shop: NOT_READY, retry: false, setup: 'The "{x}" custom field must be set to "Show in Online Store" > "Collect information from customer".' },
    SELECTION_INVALID:     { shop: "Your box selection changed. Please pick the items again.", retry: false },
    DATA_TOO_LONG:         { shop: "Too many different items for one box. Please pick fewer different items.", retry: false },
    CART_NETWORK:          { shop: "We couldn't reach the store. Please check your connection and try again.", retry: true },
    CART_INVALID_RESPONSE: { shop: "The store sent an unexpected reply. Please try again.", retry: true },
    CART_FIELD_REJECTED:   { shop: NOT_READY, retry: false, setup: "The store rejected the box custom fields (code 2003): they must accept customer input on the store." },
    CART_REJECTED:         { shop: "{x}", retry: true }
  };
  function GiftBoxError(code, detail, cause) {
    var def = ERRORS[code] || ERRORS.CART_REJECTED, d = detail == null ? "" : String(detail);
    var e = new Error(def.shop.replace("{x}", d || "please try again"));
    e.name = "GiftBoxError";
    e.code = code;
    e.retry = !!def.retry;
    e.setup = def.setup ? def.setup.replace("{x}", d) : "";
    e.cause = cause;
    return e;
  }
  // Any failure becomes a GiftBoxError, so the view needs one code path only.
  function asGiftBoxError(err, fallbackCode) {
    return err && err.name === "GiftBoxError" ? err : GiftBoxError(fallbackCode, err && err.message, err);
  }
  function report(err) {
    if (err.setup) log("error", err.code + ": " + err.setup, err.cause || "");
    else log("warn", err.code + ": " + err.message, err.cause || "");
  }

  /* ---------- Requests ---------- */
  function getJson(url) {
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = ctl && setTimeout(function () { ctl.abort(); }, GET_TIMEOUT);
    return fetch(url, { credentials: "same-origin", headers: { Accept: "application/json" }, signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        if (!r.ok) { var e = new Error("the store returned HTTP " + r.status); e.status = r.status; throw e; }
        return r.text().then(parseJson);
      })
      .then(function (j) { clearTimeout(timer); return j; }, function (e) {
        clearTimeout(timer);
        if (e.name === "AbortError") e = new Error("the store took too long to respond");
        else if (e.name === "TypeError") e = new Error("please check your internet connection");
        else if (e.name === "SyntaxError") e = new Error("unexpected response from the store");
        throw e;
      });
  }
  function collectionPage(handle, page) {
    return getJson("/collections/" + encodeURIComponent(handle) + "?format=json&page=" + page + "&per_page=" + API_PER_PAGE)
      .then(function (j) {
        var c = (j && j.collection) || j || {};
        var list = c.products || (j.data && j.data.products);
        if (!Array.isArray(list)) throw new Error("unexpected response from the store");
        return { products: list, total: Number(c.page_context && c.page_context.total_pages) || 0 };
      });
  }
  // Every page of a collection. stopWhen(list) ends early once it returns true. A failed page is tried
  // once more and then fails the whole load: products are never skipped silently.
  function loadCollection(handle, stopWhen) {
    var all = [];
    function attempt(page) {
      return collectionPage(handle, page).catch(function (e) {
        if (e.status === 404) throw e;
        return new Promise(function (res) { setTimeout(res, 600); }).then(function () { return collectionPage(handle, page); });
      });
    }
    function next(page) {
      return attempt(page).then(function (res) {
        all = all.concat(res.products);
        if (stopWhen && stopWhen(res.products)) return all;
        var more = res.total ? page < res.total : res.products.length >= API_PER_PAGE;
        return more && page < MAX_PAGES ? next(page + 1) : all;
      });
    }
    return next(1);
  }

  // Storefront request with the new engine's security header.
  function sfFetch(path, opts) {
    opts = opts || {};
    if (window.zcAdapter && typeof window.zcAdapter.fetch === "function") return window.zcAdapter.fetch(path, opts);
    var method = (opts.method || "GET").toUpperCase();
    var o = { method: method, credentials: "same-origin", body: opts.body, headers: { Accept: "application/json" } };
    if (method !== "GET") o.headers["x-zcsrf-token"] = "zoscsparam=" + getCookie("zoscscook");
    return fetch(window.location.origin + path, o);
  }
  // Any storefront cart reply -> its JSON body, or CART_NETWORK / CART_INVALID_RESPONSE.
  function cartJson(request) {
    return request.then(function (r) {
      return r.text().then(function (t) {
        try { return parseJson(t); } catch (e) { throw GiftBoxError("CART_INVALID_RESPONSE", "", "HTTP " + r.status + " " + String(t).slice(0, 200)); }
      });
    }, function (e) { throw GiftBoxError("CART_NETWORK", "", e); });
  }
  function isNewEngine() {
    return !!(window.zcAdapter && typeof window.zcAdapter.fetch === "function") || !(window.$X && typeof window.$X.post === "function");
  }

  /* ---------- Product data: turn Zoho JSON into cards. Adjust here if the JSON keys differ ---------- */
  function pid(p) { return String(p.product_id || p.id || ""); }
  function vid(v) { return String(v.variant_id || v.id || ""); }
  function pname(p) { return p.name || p.title || ""; }
  function mediaUrl(o) {
    if (!o) return "";
    var u = (o.cover_media && o.cover_media.url) || (o.media && o.media[0] && o.media[0].url) ||
            o.image_url || o.image || (o.images && o.images[0] && (o.images[0].url || o.images[0])) || "";
    return typeof u === "string" ? u : "";
  }
  function variantLabel(v) {
    var s = v.name || v.variant_name || "";
    if (!s && v.options && v.options.length) s = v.options.map(function (o) { return o.value || o; }).join(" / ");
    if (!s) s = [v.attribute_option_name_first, v.attribute_option_name_second, v.attribute_option_name_third].filter(Boolean).join(" / ");
    return String(s).replace(/#[0-9a-fA-F]{3,8}/g, "").replace(/\s+/g, " ").trim();
  }
  function price(p, v) {
    return String((v && (v.selling_price_formatted || v.price_formatted)) || p.selling_price_formatted || p.price_formatted ||
                  (v && (v.selling_price || v.price)) || p.selling_price || p.price || "");
  }
  function labelPrice(p, v) {
    return String((v && (v.label_price_formatted || v.mrp_formatted)) || p.label_price_formatted || p.mrp_formatted || "");
  }
  // How many of this variant may go into one box: its stock, at most the box size.
  function maxQty(v, cap) {
    if (v.available === false || v.is_available === false) return 0;
    var s = v.available_stock;
    return s === null || s === undefined || s === "" ? cap : Math.max(0, Math.min(Number(s) || 0, cap));
  }
  // One card per variant; the wrapper product itself is never listed.
  function toCards(products, wrapperId, boxSize) {
    var out = [], seen = {};
    products.forEach(function (p) {
      if (wrapperId && pid(p) === wrapperId) return;
      var vs = p.variants && p.variants.length ? p.variants : [p];
      vs.forEach(function (v) {
        var id = vid(v);
        if (!/^\d+$/.test(id) || seen[id]) return;
        seen[id] = true;
        out.push(Object.freeze({
          variantId: id, name: pname(p),
          url: /^\/[^\/\\]/.test(String(p.url || "")) ? String(p.url) : "",
          label: vs.length > 1 ? variantLabel(v) : "",
          image: mediaUrl(v) || mediaUrl(p),
          price: price(p, v), mrp: labelPrice(p, v),
          max: maxQty(v, boxSize)
        }));
      });
    });
    return out;
  }

  /* ---------- Settings ---------- */
  function readConfig(root) {
    var d = root.dataset;
    var name = clean(d.boxName) || "Gift Box";
    return Object.freeze({
      name: name,
      // 2-10 items: 10 different variants as "variantId:qty, ..." is about 230 characters,
      // which fits the 255-character single-line data field.
      count: clamp(clean(d.pickCount), MIN_PICK, MAX_PICK, 3),
      collection: clean(d.pickCollection),
      wrapperName: clean(d.wrapperName),
      layout: clean(d.layout) === "slider" ? "slider" : "grid",
      perPage: clamp(clean(d.perPage), 4, 48, 12),
      cols: clamp(clean(d.cols), 2, 6, 4),
      colsMobile: clamp(clean(d.colsMobile), 1, 2, 2),
      toast: clean(d.toast) !== "off",
      colours: { Button: d.colorButton, ButtonText: d.colorButtonText, Accent: d.colorAccent, Hover: d.colorHover, HoverText: d.colorHoverText, Text: d.colorText }
    });
  }

  /* ---------- Colours ---------- */
  // Accept only real colour values (#hex, rgb()/hsl()); anything else follows the theme.
  function safeColor(v) {
    v = clean(v).replace(/\s+/g, "");
    if (/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) v = "#" + v;
    if (/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) return v;
    return /^(rgb|rgba|hsl|hsla)\([0-9.,%\s/]+\)$/i.test(v) ? v : "";
  }
  // Each colour setting starts at the theme's default hex code. That default (or an empty value) follows the
  // store theme; any other colour overrides it. Returns the custom properties set, for popups outside the block.
  function applyColours(root, colours) {
    var vars = {};
    function set(k, v) { vars[k] = v; root.style.setProperty(k, v); }
    [["Button", "--gbb-o-btn", "#7C5637"], ["ButtonText", "--gbb-o-btn-text", "#FFFFFF"], ["Accent", "--gbb-o-accent", "#7C5637"],
     ["Hover", "--gbb-o-btn-hover", "#4F3622"], ["HoverText", "--gbb-o-btn-hover-text", "#FFFFFF"], ["Text", "--gbb-o-text", "#000000"]]
      .forEach(function (s) {
        var c = safeColor(colours[s[0]]);
        // The picker may add full opacity ("#7C5637FF"): the same colour as "#7C5637".
        if (c && c.toUpperCase().replace(/^(#[0-9A-F]{6})FF$/, "$1") !== s[2]) set(s[1], c);
      });
    // Own button colour without a hover colour: hover is a slightly darker shade of it.
    if (vars["--gbb-o-btn"] && !vars["--gbb-o-btn-hover"]) set("--gbb-o-btn-hover", "color-mix(in srgb, " + vars["--gbb-o-btn"] + " 82%, #000)");

    // Keep text readable: text too close to its background (light text on a light button) becomes black or white.
    function toRgb(v) {
      if (!v) return null;
      var probe = document.createElement("span");
      probe.style.color = v;
      root.appendChild(probe);
      var c = window.getComputedStyle(probe).color;
      probe.remove();
      var m = c.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
      if (m) return [m[1] * 255, m[2] * 255, m[3] * 255];
      m = c.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/);
      if (!m || m[4] === "0") return null;   // transparent: nothing to compare against
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    }
    function lum(rgb) {
      var a = rgb.map(function (x) { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); });
      return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
    }
    function contrast(a, b) { var l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); }
    function cssVar(n) { return window.getComputedStyle(root).getPropertyValue(n).trim(); }
    function fix(fixVar, textVar, bgVar) {
      var bg = toRgb(cssVar(bgVar)), fg = toRgb(cssVar(textVar));
      if (!bg || !fg || contrast(fg, bg) >= 3) return;
      set(fixVar, contrast([0, 0, 0], bg) >= contrast([255, 255, 255], bg) ? "#111111" : "#FFFFFF");
    }
    var FIXES = [["--gbb-fix-btn-text", "--gbb-btn-text", "--gbb-btn"],
                 ["--gbb-fix-hover-text", "--gbb-btn-hover-text", "--gbb-btn-hover"],
                 ["--gbb-fix-accent-text", "--gbb-accent-text", "--gbb-accent"]];
    function fixAll() {
      FIXES.forEach(function (f) { root.style.removeProperty(f[0]); delete vars[f[0]]; });   // measure the real colours
      FIXES.forEach(function (f) { fix(f[0], f[1], f[2]); });
    }
    // The check reads the computed colours, so it must run after gift_box.css has applied.
    if (cssVar("--gbb-btn")) fixAll();
    else {
      var css = document.querySelector('link[href*="gift_box.css"]');
      if (css) css.addEventListener("load", fixAll, { once: true });
      window.addEventListener("load", fixAll, { once: true });
    }
    return vars;
  }

  /* ---------- Store: all data, no page access ---------- */
  function createStore(cfg) {
    var st = {
      state: "loading",     // "loading" | "ready" | "error"
      error: null,          // GiftBoxError when state is "error"
      cards: [], byId: {},  // cards, and variantId -> card
      selection: {},        // variantId -> quantity
      page: 0,
      busy: false,          // checkout running
      wrapper: null         // { variantId, productId, price, image, fields: { display, data } }
    };
    st.total = function () { return Object.keys(st.selection).reduce(function (n, k) { return n + st.selection[k]; }, 0); };
    st.isFull = function () { return st.total() === cfg.count; };
    st.pageCount = function () { return Math.max(1, Math.ceil(st.cards.length / cfg.perPage)); };
    st.pageCards = function () {
      if (cfg.layout === "slider") return st.cards;
      return st.cards.slice(st.page * cfg.perPage, (st.page + 1) * cfg.perPage);
    };
    st.setPage = function (p) { st.page = Math.max(0, Math.min(st.pageCount() - 1, p)); };
    st.setLoading = function () { st.state = "loading"; st.error = null; };
    st.setError = function (err) { st.state = "error"; st.error = err; };
    st.setReady = function (cards, wrapper) {
      st.cards = cards; st.byId = {}; st.selection = {}; st.page = 0; st.wrapper = wrapper;
      cards.forEach(function (c) { st.byId[c.variantId] = c; });
      st.state = "ready"; st.error = null;
    };
    // Returns the card when the quantity changed, else null.
    st.change = function (id, delta) {
      var c = Object.prototype.hasOwnProperty.call(st.byId, id) ? st.byId[id] : null, q = st.selection[id] || 0;
      if (!c || st.busy) return null;
      if (delta > 0 && (st.total() >= cfg.count || q >= c.max)) return null;
      if (delta < 0 && q < 1) return null;
      q += delta;
      if (q > 0) st.selection[id] = q; else delete st.selection[id];
      return c;
    };
    st.clearSelection = function () { st.selection = {}; };
    // The picks as [{ card, qty }], or null when anything is off (unknown card, wrapper, quantity, total).
    st.validPicks = function () {
      var keys = Object.keys(st.selection), sum = 0;
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i], q = st.selection[k], c = st.byId[k];
        if (!c || k === st.wrapper.variantId || typeof q !== "number" || q % 1 !== 0 || q < 1 || q > c.max) return null;
        sum += q;
      }
      return sum === cfg.count ? keys.map(function (k) { return { card: st.byId[k], qty: st.selection[k] }; }) : null;
    };
    return st;
  }

  /* ---------- View: draws the store ---------- */
  function createView(root, st, cfg, colourVars) {
    var el = {};
    all(root, "[data-el]").forEach(function (n) { el[n.getAttribute("data-el")] = n; });
    var toastEl = null, toastTimer = null, slowTimer = null, onRetry = null;

    el.title.textContent = cfg.name;
    el.boxName.textContent = cfg.name;
    el.counterText.textContent = "Select any " + cfg.count + " items";
    root.classList.add("gbb--" + cfg.layout);

    // Cards per row for the screen width: the setting on desktop, at most 3 on tablets, the mobile setting on phones.
    function syncColumns() {
      var w = window.innerWidth;
      root.style.setProperty("--gbb-cols", String(w <= 600 ? cfg.colsMobile : w <= 1024 ? Math.min(cfg.cols, 3) : cfg.cols));
      syncArrows();
    }

    // The sticky counter stays below a fixed or sticky theme header (any full-width bar pinned to the top).
    var topBars = [], topQueued = false;
    function scanTopBars() {
      var vw = window.innerWidth;
      topBars = all(document.body, "header, nav, [class*='header' i], [id*='header' i], [class*='announcement' i], [class*='sticky' i]").filter(function (h) {
        if (root.contains(h) || h.contains(root)) return false;
        var pos = window.getComputedStyle(h).position;
        if (pos !== "fixed" && pos !== "sticky") return false;
        var r = h.getBoundingClientRect();
        return r.height > 0 && r.height < 250 && r.width > vw * 0.5 && r.top <= 20;
      });
    }
    function syncTop() {
      if (topQueued) return;
      topQueued = true;
      window.requestAnimationFrame(function () {
        topQueued = false;
        var bottom = 0;
        topBars.forEach(function (h) {
          var r = h.getBoundingClientRect();
          if (r.height > 0 && r.top <= 20 && r.bottom > 0) bottom = Math.max(bottom, r.bottom);
        });
        root.style.setProperty("--gbb-top", Math.round(bottom) + "px");
      });
    }

    function status(html, cls) {
      el.status.className = "gbb-status" + (cls ? " " + cls : "");
      el.status.innerHTML = html;
      el.status.hidden = false;
      el.products.hidden = true;
      el.bottom.hidden = true;
    }
    function showLoading() {
      clearTimeout(slowTimer);
      var sk = "";
      for (var i = 0; i < Math.min(cfg.cols, 4); i++) sk += '<div class="gbb-skeleton"></div>';
      status('<div class="gbb-spinner" role="presentation"></div>' +
             '<p class="gbb-status-text" role="status">Loading products…</p>' +
             '<p class="gbb-status-slow" hidden>This is taking a little longer than usual. Please wait…</p>' +
             '<div class="gbb-skeletons" aria-hidden="true">' + sk + "</div>", "is-loading");
      slowTimer = setTimeout(function () {
        var slow = el.status.querySelector(".gbb-status-slow");
        if (slow) slow.hidden = false;
      }, SLOW_AFTER);
    }
    function showError(err) {
      clearTimeout(slowTimer);
      status('<p class="gbb-status-text" role="alert">' + esc(err.message) + "</p>" +
             (IN_EDITOR && err.setup ? '<p class="gbb-status-hint"><b>Store setup:</b> ' + esc(err.setup) + "</p>" : "") +
             (err.retry ? '<button type="button" class="gbb-retry" data-act="retry">Try again</button>' : ""), "is-error");
    }
    function showReady() {
      clearTimeout(slowTimer);
      el.status.hidden = true;
      el.products.hidden = false;
      el.bottom.hidden = false;
      var w = st.wrapper;
      el.total.textContent = w.price ? "Total: " + w.price : "";
      if (w.image) { el.boxImg.src = w.image; el.boxImg.hidden = false; }
      renderCards();
    }
    function render() {
      if (st.state === "loading") showLoading();
      else if (st.state === "error") showError(st.error);
      else showReady();
    }

    function cardHtml(c) {
      var name = c.url ? '<a class="gbb-name" href="' + esc(c.url) + '" title="' + esc(c.name) + '">' + esc(c.name) + "</a>"
                       : '<div class="gbb-name" title="' + esc(c.name) + '">' + esc(c.name) + "</div>";
      var priceHtml = c.price ? '<div class="gbb-price"><span>' + esc(c.price) + "</span>" + (c.mrp && c.mrp !== c.price ? "<s>" + esc(c.mrp) + "</s>" : "") + "</div>" : "";
      var actions = c.max < 1 ? '<div class="gbb-soldout-text">Out of stock</div>'
        : '<button type="button" class="gbb-add" data-act="plus">Add to box</button>' +
          '<div class="gbb-stepper"><button type="button" data-act="minus" aria-label="Remove one ' + esc(c.name) + '">&minus;</button>' +
          '<span aria-live="polite">0</span><button type="button" data-act="plus" aria-label="Add one more ' + esc(c.name) + '">+</button></div>';
      return '<div class="gbb-card' + (c.max < 1 ? " is-soldout" : "") + '" data-vid="' + esc(c.variantId) + '">' +
        '<span class="gbb-badge"></span>' +
        '<div class="gbb-img"><img loading="lazy" decoding="async" src="' + esc(c.image || PLACEHOLDER_IMG) + '" alt="' + esc(c.name) + '"></div>' +
        '<div class="gbb-info">' + name + '<div class="gbb-variant">' + esc(c.label) + "</div>" + priceHtml +
        '<div class="gbb-actions">' + actions + "</div></div></div>";
    }
    function renderCards() {
      el.track.innerHTML = st.pageCards().map(cardHtml).join("");
      el.track.scrollLeft = 0;
      renderPager();
      update();
      syncArrows();
    }
    // Page buttons: Previous, 1 … around the current page … last, Next.
    function renderPager() {
      var n = st.pageCount(), cur = st.page;
      if (cfg.layout === "slider" || n < 2) { el.pager.hidden = true; el.pager.innerHTML = ""; return; }
      var pages = [], last = -1;
      for (var i = 0; i < n; i++) if (i === 0 || i === n - 1 || Math.abs(i - cur) <= 1) pages.push(i);
      var html = '<button type="button" class="gbb-page" data-page="' + (cur - 1) + '" aria-label="Previous page"' + (cur === 0 ? " disabled" : "") + ">&lsaquo;</button>";
      pages.forEach(function (p) {
        if (p - last > 1) html += '<span class="gbb-page-gap" aria-hidden="true">…</span>';
        html += '<button type="button" class="gbb-page" data-page="' + p + '" aria-label="Page ' + (p + 1) + '"' + (p === cur ? ' aria-current="page"' : "") + ">" + (p + 1) + "</button>";
        last = p;
      });
      html += '<button type="button" class="gbb-page" data-page="' + (cur + 1) + '" aria-label="Next page"' + (cur === n - 1 ? " disabled" : "") + ">&rsaquo;</button>";
      el.pager.innerHTML = html;
      el.pager.hidden = false;
    }
    // Arrows move one screen of cards. The browser's own smooth scroll fights scroll snapping (clicks get
    // swallowed or bounce back), so the arrows animate scrollLeft themselves with snapping paused.
    var slideFrame = 0, slideTimer = 0, slideTarget = null;
    function slide(dir) {
      var t = el.track, cards = t.children;
      if (!cards.length) return;
      var first = cards[0].offsetLeft;
      var step = cards.length > 1 ? cards[1].offsetLeft - first : t.clientWidth;
      var perView = Math.max(1, Math.round((t.clientWidth + 1) / step));
      var from = slideTarget === null ? t.scrollLeft : slideTarget;   // a click mid-animation continues from its target
      var index = Math.max(0, Math.min(cards.length - 1, Math.round(from / step) + dir * perView));
      var max = t.scrollWidth - t.clientWidth;
      animateScroll(Math.max(0, Math.min(max, cards[index].offsetLeft - first)));
    }
    function animateScroll(to) {
      var t = el.track, start = t.scrollLeft, began = 0;
      var duration = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 350;
      cancelAnimationFrame(slideFrame);
      clearTimeout(slideTimer);
      slideTarget = to;
      t.style.scrollSnapType = "none";
      t.style.scrollBehavior = "auto";
      function finish() {
        cancelAnimationFrame(slideFrame);
        clearTimeout(slideTimer);
        t.scrollLeft = to;
        t.style.scrollSnapType = "";
        t.style.scrollBehavior = "";
        slideTarget = null;
        syncArrows();
      }
      function frame(now) {
        if (!began) began = now;
        var p = duration ? Math.min(1, (now - began) / duration) : 1;
        if (p >= 1) return finish();
        t.scrollLeft = start + (to - start) * (1 - Math.pow(1 - p, 3));   // ease-out
        slideFrame = requestAnimationFrame(frame);
      }
      slideFrame = requestAnimationFrame(frame);
      slideTimer = setTimeout(finish, duration + 100);   // browsers pause frames in hidden or throttled tabs
    }
    function syncArrows() {
      if (cfg.layout !== "slider" || !el.prev) return;
      var t = el.track, slack = 8;   // scroll snapping can stop a few pixels from either end
      el.prev.disabled = t.scrollLeft <= slack;
      el.next.disabled = t.scrollLeft + t.clientWidth >= t.scrollWidth - slack;
    }

    // Counter, box bar and the cards on screen. Cheap: no cards are rebuilt.
    function update() {
      var t = st.total(), full = st.isFull();
      el.circle.className = "gbb-circle" + (full ? " is-done" : "");
      el.circle.innerHTML = full ? "&#10003;" : String(t);
      el.picked.textContent = t ? t + " of " + cfg.count + " selected" : "";
      el.buy.hidden = !full;
      el.buy.disabled = st.busy;
      all(el.track, ".gbb-card").forEach(function (card) {
        var id = card.getAttribute("data-vid"), c = st.byId[id], q = st.selection[id] || 0;
        card.classList.toggle("is-selected", q > 0);
        card.querySelector(".gbb-badge").textContent = "x" + q;
        var span = card.querySelector(".gbb-stepper span");
        if (span) span.textContent = q;
        var minus = card.querySelector('[data-act="minus"]');
        if (minus) minus.disabled = st.busy || q < 1;
        all(card, '[data-act="plus"]').forEach(function (b) { b.disabled = st.busy || st.total() >= cfg.count || q >= c.max; });
      });
    }

    // Popups live on <body>, outside the block: give them the block's colour settings.
    function themed(node) {
      Object.keys(colourVars).forEach(function (k) { node.style.setProperty(k, colourVars[k]); });
      return node;
    }
    function toast(msg) {
      if (!cfg.toast) return;
      if (toastEl) toastEl.remove();
      clearTimeout(toastTimer);
      var t = toastEl = themed(document.createElement("div"));
      t.className = "gbb-toast";
      t.setAttribute("role", "status");
      t.innerHTML = "<b>&#10003;</b>" + esc(msg);
      document.body.appendChild(t);
      toastTimer = setTimeout(function () {
        t.style.opacity = "0";
        setTimeout(function () { t.remove(); if (toastEl === t) toastEl = null; }, 250);
      }, 1200);
    }
    // Checkout errors: a dialog with "Try again" when retrying can help.
    function dialog(err, retry) {
      var dlg = el.dialog;
      dlg.querySelector(".gbb-dlg-title").textContent = err.retry ? "Something went wrong" : "Can't complete this box";
      dlg.querySelector(".gbb-dlg-text").textContent = err.message;
      var again = dlg.querySelector('[data-act="dlg-retry"]');
      again.hidden = !(err.retry && retry);
      onRetry = err.retry ? retry : null;
      if (typeof dlg.showModal === "function") { if (!dlg.open) dlg.showModal(); } else window.alert(err.message);
    }
    el.dialog.addEventListener("click", function (e) {
      var act = e.target.getAttribute && e.target.getAttribute("data-act");
      if (e.target === el.dialog || act === "dlg-close" || act === "dlg-retry") el.dialog.close();
      if (act === "dlg-retry" && onRetry) onRetry();
    });

    function init() {
      scanTopBars(); syncTop(); syncColumns();
      setTimeout(function () { scanTopBars(); syncTop(); }, 1500);   // header scripts may load late
      var resizeTimer = null;
      window.addEventListener("resize", function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () { scanTopBars(); syncTop(); syncColumns(); }, 120);
      });
      window.addEventListener("scroll", syncTop, { passive: true });
      // Scroll snapping can settle after the last scroll event, so check again once scrolling stops.
      var arrowTimer = null;
      el.track.addEventListener("scroll", function () {
        syncArrows();
        clearTimeout(arrowTimer);
        arrowTimer = setTimeout(syncArrows, 150);
      }, { passive: true });
      el.track.addEventListener("scrollend", syncArrows);
    }

    return { el: el, init: init, render: render, renderCards: renderCards, update: update, slide: slide, toast: toast, dialog: dialog };
  }

  /* ---------- Setup: products, wrapper and its custom fields. Resolves { cards, wrapper } or rejects ---------- */
  function readFields(list) {
    function idOf(c) { return String(c.customfield_id || c.field_id || c.id || ""); }
    function find(def) {
      return list.filter(function (c) { return norm(c.api_name || c.placeholder) === def.api; })[0] ||
             list.filter(function (c) { return norm(c.label || c.field_name || c.name) === norm(def.label); })[0] || null;
    }
    function info(c, def) {
      if (!c) throw GiftBoxError("FIELD_MISSING", def.label);
      if (c.edit_on_store === false) throw GiftBoxError("FIELD_NOT_EDITABLE", c.label || def.label);
      return { id: idOf(c), label: c.label || def.label, type: c.data_type || "string", max: Number(c.max_length) > 0 ? Number(c.max_length) : FIELD_MAX };
    }
    var display = info(find(FIELDS.display), FIELDS.display);
    var data = info(find(FIELDS.data), FIELDS.data);
    if (data.id === display.id) throw GiftBoxError("FIELD_MISSING", FIELDS.data.label);
    return { display: display, data: data };
  }
  function loadWrapper(cfg) {
    var want = norm(cfg.wrapperName);
    function pick(list) { return list.filter(function (p) { return norm(pname(p)) === want; })[0] || null; }
    return loadCollection(WRAPPER_COLLECTION, function (list) { return !!pick(list); })
      .then(pick, function (e) { throw GiftBoxError("WRAPPER_FAILED", e.message, e); })
      .then(function (w) {
        if (!w) throw GiftBoxError("WRAPPER_NOT_FOUND", cfg.wrapperName);
        var wv = w.variants && w.variants.length ? w.variants[0] : w;
        if (!w.url) throw GiftBoxError("WRAPPER_DETAIL_FAILED", "no product page", w);
        // The custom fields are only in the product JSON, not the collection JSON. If this request fails the
        // setup is unverified, which blocks the box: it is never treated as valid.
        return getJson(w.url + (w.url.indexOf("?") > -1 ? "&" : "?") + "format=json")
          .then(null, function (e) { throw GiftBoxError("WRAPPER_DETAIL_FAILED", e.message, e); })
          .then(function (j) {
            var p = j.product || j;
            var pv = p.variants && p.variants.length ? p.variants[0] : null;
            var list = [].concat(p.custom_fields || [], (pv && pv.custom_fields) || []);
            return {
              variantId: vid(wv), productId: pid(w), price: price(w, wv), image: mediaUrl(wv) || mediaUrl(w),
              fields: readFields(list)
            };
          });
      });
  }
  function loadSetup(cfg) {
    if (!cfg.collection || !cfg.wrapperName) return Promise.reject(GiftBoxError("NOT_CONFIGURED"));
    var products = loadCollection(cfg.collection).then(null, function (e) {
      throw GiftBoxError(e.status === 404 ? "COLLECTION_NOT_FOUND" : "COLLECTION_FAILED", e.status === 404 ? cfg.collection : e.message, e);
    });
    return Promise.all([products, loadWrapper(cfg)]).then(function (res) {
      var cards = toCards(res[0], res[1].productId, cfg.count);
      if (!cards.length) throw GiftBoxError("COLLECTION_EMPTY", cfg.collection);
      return { cards: cards, wrapper: res[1] };
    });
  }

  /* ---------- Checkout: validate, then add the box to the cart ---------- */
  function createCheckout(st, cfg) {
    // Readable list for the order. Too long for the field: a compact form, then cut.
    function displayValue(picks, field) {
      var full = picks.map(function (s) { return s.card.name + (s.card.label ? " - " + s.card.label : "") + " x " + s.qty; })
        .join(field.type === "multiline" ? "\n" : " | ");
      if (full.length <= field.max) return full;
      var compact = picks.map(function (s) { return s.card.name + (s.card.label ? " (" + s.card.label + ")" : "") + " x" + s.qty; }).join("|");
      return compact.length <= field.max ? compact : compact.slice(0, field.max - 1) + "…";
    }
    // Both fields are required: the stock function reads "variantId:qty, ..." from the data field.
    function buildFields() {
      var picks = st.validPicks();
      if (!picks) throw GiftBoxError("SELECTION_INVALID");
      var f = st.wrapper.fields;
      var data = picks.map(function (s) { return s.card.variantId + ":" + s.qty; }).join(", ");   // ", " lets the cart wrap it
      if (data.length > f.data.max) throw GiftBoxError("DATA_TOO_LONG");
      return [
        { customfield_id: f.display.id, label: f.display.label, data_type: f.display.type, value: displayValue(picks, f.display) },
        { customfield_id: f.data.id, label: f.data.label, data_type: f.data.type, value: data }
      ];
    }
    function rejected(body) {
      var code = body && (body.code != null ? body.code : body.status_code);
      if (String(code) === "2003") return GiftBoxError("CART_FIELD_REJECTED", "", body);
      var msg = body && ((body.error && body.error.message) || body.message);
      return GiftBoxError("CART_REJECTED", msg || "The store could not add the box to the cart. Please try again.", body);
    }

    /* New engine: remove an earlier box (Zoho would merge both into one line), then POST /addtocart. */
    function removeEarlierBoxes(attempt) {
      return cartJson(sfFetch("/storefront/api/v1/cart")).then(function (cart) {
        if (!cart || !Array.isArray(cart.items)) throw GiftBoxError("CART_INVALID_RESPONSE", "", cart);
        var has = cart.items.some(function (i) { return i.selected_variant && String(i.selected_variant.id) === st.wrapper.variantId; });
        if (!has || attempt >= 3) return;
        return cartJson(sfFetch("/cart/change?variant_id=" + encodeURIComponent(st.wrapper.variantId) + "&sections=", { method: "DELETE" }))
          .then(function () { return removeEarlierBoxes(attempt + 1); });
      });
    }
    function addNewEngine(fields) {
      var fd = new FormData();
      fd.append("variant_id", st.wrapper.variantId);
      fd.append("product_id", st.wrapper.productId);
      fd.append("quantity", "1");
      fd.append("custom_fields", JSON.stringify(fields));
      return removeEarlierBoxes(0)
        .then(function () { return cartJson(sfFetch("/addtocart", { method: "POST", body: fd })); })
        .then(function (body) {
          if (!body || String(body.code) !== "0") throw rejected(body);
          return window.location.origin + "/checkout";
        });
    }
    /* Old engine: a fresh Buy Now cart, so this box never merges into an earlier, abandoned one. */
    function addOldEngine(fields, isRetry) {
      return new Promise(function (resolve, reject) {
        delCookie("zcid_buy_now");
        var zcid = getCookie("zcid");
        if (zcid) delCookie("zcid");   // Buy Now must not touch the normal cart
        window.$X.post({
          url: window.location.origin + "/store-user/api/v1/cart/addToCart",
          bodyJSON: { product_variant_id: st.wrapper.variantId, quantity: 1, custom_fields: fields },
          headers: { "X-ZCSRF-TOKEN": "csrfp=" + getCookie("csrfc") },
          args: { zcid: zcid },
          handler: function (args) {
            if (args && args.zcid) setCookie("zcid", args.zcid, 734); else delCookie("zcid");
            var res;
            if (!this.responseText) return reject(GiftBoxError("CART_NETWORK", "", "empty reply"));
            try { res = parseJson(this.responseText); } catch (e) { return reject(GiftBoxError("CART_INVALID_RESPONSE", "", this.responseText)); }
            var cd = res && res.cart_details;
            if (cd && cd.items && cd.cart_id) {
              setCookie("zcid_buy_now", cd.cart_id, 734);
              sessionStorage.setItem("isBuyNowCheckout", "true");
              resolve(window.location.origin + "/checkout?checkout_id=" + cd.cart_id);
            } else if (cd && OLD_ENGINE_RETRY_CODES.indexOf(cd.code) > -1 && !isRetry) {
              resolve(addOldEngine(fields, true));
            } else {
              reject(rejected(cd || res));
            }
          }
        });
      });
    }
    // Resolves the checkout address, or rejects with a GiftBoxError.
    return function run() {
      var fields;
      try { fields = buildFields(); } catch (e) { return Promise.reject(e); }
      return (isNewEngine() ? addNewEngine(fields) : addOldEngine(fields, false))
        .then(null, function (e) { throw asGiftBoxError(e, "CART_NETWORK"); });
    };
  }

  /* ---------- One block ---------- */
  function init(root) {
    if (root.getAttribute("data-gbb-ready")) return;
    root.setAttribute("data-gbb-ready", "1");
    var cfg = readConfig(root);
    var colourVars = applyColours(root, cfg.colours);
    var st = createStore(cfg);
    var view = createView(root, st, cfg, colourVars);
    var checkout = createCheckout(st, cfg);
    var el = view.el;
    view.init();

    function load() {
      st.setLoading();
      view.render();
      loadSetup(cfg).then(function (res) {
        st.setReady(res.cards, res.wrapper);
        view.render();
      }, function (err) {
        err = asGiftBoxError(err, "COLLECTION_FAILED");
        report(err);
        st.setError(err);
        view.render();
      });
    }

    function buy() {
      if (st.busy || !st.isFull()) return;
      st.busy = true;
      view.update();
      checkout().then(function (url) { window.location.href = url; }, function (err) {
        report(err);
        st.busy = false;
        if (err.code === "SELECTION_INVALID") st.clearSelection();
        view.update();
        view.dialog(err, buy);
      });
    }

    root.addEventListener("click", function (e) {
      var t = e.target.closest("button");
      if (!t || !root.contains(t)) return;
      var act = t.getAttribute("data-act");
      if (act === "retry") return load();
      if (act === "buy") return buy();
      if (act === "prev" || act === "next") return view.slide(act === "next" ? 1 : -1);
      if (t.hasAttribute("data-page")) {
        st.setPage(Number(t.getAttribute("data-page")));
        view.renderCards();
        el.products.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      if (act === "plus" || act === "minus") {
        var card = t.closest(".gbb-card");
        var c = card && st.change(card.getAttribute("data-vid"), act === "plus" ? 1 : -1);
        if (!c) return;
        view.update();
        if (act === "plus") view.toast(c.name + (c.label ? " (" + c.label + ")" : "") + " added to box");
      }
    });

    load();
  }

  function boot() { all(document, "[data-gbb]").forEach(init); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
  // The theme editor replaces the block's HTML after a setting changes: start the new copy too.
  if (IN_EDITOR && window.MutationObserver) {
    var queued = false;
    new MutationObserver(function () {
      if (queued) return;
      queued = true;
      setTimeout(function () { queued = false; boot(); }, 100);
    }).observe(document.documentElement, { childList: true, subtree: true });
  }
})();
