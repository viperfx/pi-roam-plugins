import { createHash, randomBytes } from "node:crypto";
import type { HttpRequest, HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { assetMime, type ClientAssets, rasterAsset } from "./client-archive.ts";
import { FRAME_ROUTE, MAX_DIAGRAM_PAGES, MAX_PAGE_NAME } from "./contract.ts";
import { FRAME_IMAGE_EXPORT } from "./frame-image-export.ts";

const MAX_LEASES = 256;
const LEASE_MS = 2 * 60 * 60 * 1000;

// Draw.io 31.4.2's public build reads these globals before starting. CSP also limits asset requests to this lease.
const PRECONFIG = `
window.DRAWIO_PUBLIC_BUILD = true;
window.DRAWIO_BASE_URL = new URL('.', location.href).href;
window.DRAWIO_SERVER_URL = window.DRAWIO_BASE_URL;
window.DRAWIO_LIGHTBOX_URL = window.DRAWIO_BASE_URL;
window.EXPORT_URL = window.DRAWIO_BASE_URL + 'disabled';
window.VSS_CONVERT_URL = window.EXPORT_URL;
window.PROXY_URL = window.EXPORT_URL;
window.SAVE_URL = window.EXPORT_URL;
window.REALTIME_URL = window.EXPORT_URL;
window.ALLOW_CUSTOM_PLUGINS = false;
window.DRAWIO_CONFIG = {compressXml: false};
urlParams['sync'] = 'manual';
`;

// embedMessageSource is the upstream JSON protocol's peer for both sends and receives. Give it a dedicated port.
// A new document in the same frame has a different realm; it cannot receive messages addressed to this port.
const POSTCONFIG = `
window.ICONSEARCH_PATH = null;
window.ICON_SERVICE_PATH = null;
(function () {
  const root = document.documentElement;
  if (window.parent === window) return;
  Editor.suppressNewWindows = true;
  Graph.prototype.openLink = function () {};
  document.addEventListener('click', function (event) {
    if (event.target.closest && event.target.closest('a[href], a[*|href]')) event.preventDefault();
  }, true);
  const readOnly = root.dataset.readonly === 'true';
  const channel = new MessageChannel();
  const port = channel.port1;
  const send = port.postMessage.bind(port);
  let embeddedUi;
  let imageInFlight = false;
  function pageDetails(ui) {
    return {
      index: ui.getSelectedPageIndex() ?? 0,
      name: String(ui.currentPage?.getName() ?? '').slice(0, ${MAX_PAGE_NAME})
    };
  }
${FRAME_IMAGE_EXPORT}
  if (readOnly) {
    const setData = EditorUi.prototype.setFileData;
    EditorUi.prototype.setFileData = function () {
      const answer = setData.apply(this, arguments);
      this.editor.graph.setEnabled(false);
      return answer;
    };
  }
  const loadMessage = EditorUi.prototype.createLoadMessage;
  EditorUi.prototype.createLoadMessage = function (event) {
    const message = loadMessage.call(this, event);
    if (event === 'load' || event === 'autosave') message.piPage = pageDetails(this);
    if (event === 'load') {
      if (readOnly && this.pages?.length > 1 && this.pages.length <= ${MAX_DIAGRAM_PAGES}) {
        message.piPages = this.pages.map((page) => String(page.getName() ?? '').slice(0, ${MAX_PAGE_NAME}));
      }
    }
    return message;
  };
  if (readOnly) {
    // Draw.io's quiet page switch changes the view without adding an undo entry.
    const select = EditorUi.prototype.selectPage;
    EditorUi.prototype.selectPage = function (page, _quiet, state) {
      return select.call(this, page, true, state);
    };
  }
  port.postMessage = function (data) { send(data); };
  EditorUi.prototype.embedMessageSource = port;
  // In 31.4.2 the stock Save action posts to window.parent directly, unlike load/export.
  // Route the action through the same port and let Pi Roam acknowledge persistence.
  const initializeEmbed = EditorUi.prototype.initializeEmbedMode;
  EditorUi.prototype.initializeEmbedMode = function () {
    embeddedUi = this;
    const publishPage = () => send(JSON.stringify({ event: 'drawio-page', ...pageDetails(this) }));
    for (const event of ['pageSelected', 'pageRenamed', 'pageMoved', 'pagesPatched']) {
      this.editor.addListener(event, publishPage);
    }
    if (!readOnly) {
      const graph = this.editor.graph;
      graph.addListener(mxEvent.EDITING_STARTED, () => send(JSON.stringify({ event: 'drawio-editing', active: true })));
      graph.addListener(mxEvent.EDITING_STOPPED, () => send(JSON.stringify({ event: 'drawio-editing', active: false })));
    }
    const save = this.actions.get('save');
    if (save != null) save.funct = () => {
      if (readOnly) return;
      const graph = this.editor.graph;
      if (graph.isEditing()) graph.stopEditing(!graph.isInvokesStopCellEditing());
      send(JSON.stringify({ event: 'save', xml: this.getFileData(true) }));
    };
    return initializeEmbed.apply(this, arguments);
  };
  window.addEventListener('message', function (event) {
    if (event.source !== port) event.stopImmediatePropagation();
  }, true);
  port.onmessage = function (event) {
    if (typeof event.data === 'string' && event.data.length <= 128) {
      let message;
      try { message = JSON.parse(event.data); } catch { /* upstream handles its own messages */ }
      if (message?.action === 'drawio-select-page') {
        const index = message.index;
        if (readOnly && Number.isInteger(index) && index >= 0 && index < (embeddedUi?.pages?.length ?? 0)) {
          embeddedUi.selectPage(embeddedUi.pages[index], true);
        }
        return;
      }
      if (message?.action === 'drawio-export-image') {
        const { id, format } = message;
        if (!Number.isSafeInteger(id) || id < 1 || (format !== 'png' && format !== 'svg')) return;
        const reply = { event: 'drawio-image', id, format };
        if (!embeddedUi || imageInFlight) {
          send(reply);
          return;
        }
        imageInFlight = true;
        void renderStandalone(embeddedUi, format).then(
          (blob) => send({ ...reply, blob }),
          () => send(reply)
        ).finally(() => { imageInFlight = false; });
        return;
      }
    }
    window.dispatchEvent(new MessageEvent('message', { source: port, data: event.data }));
  };
  window.parent.postMessage(JSON.stringify({ event: 'drawio-connect', token: root.dataset.token }), '*', [channel.port2]);
})();
`;

// The sandboxed frame has an opaque origin, so its own subresource requests carry no sign-in
// cookie and a sign-in proxy in front of Pi (Radius) answers them 401, leaving an empty editor.
// The entry document therefore references nothing external: the stylesheet is inlined and this
// shim, allowed by its CSP hash, asks the signed-in parent page for every asset over a private
// message channel and hands Draw.io blob URLs and proxied XHR/fetch responses instead. Direct
// asset requests from the frame are blocked by CSP, so nothing reaches the proxy unsigned.
const ASSET_SHIM = `
(function () {
  if (window.parent === window) return;
  var base = new URL('.', location.href).href;
  var basePath = new URL(base).pathname;
  var channel = new MessageChannel();
  var port = channel.port1;
  var nextId = 0;
  var pending = new Map();
  var cache = new Map();
  var syncText = new Map();
  port.onmessage = function (event) {
    var msg = event.data;
    if (!msg || typeof msg.id !== 'number') return;
    var entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg);
    else entry.reject(new Error('Draw.io asset unavailable (' + msg.status + ')'));
  };
  function assetPath(url) {
    var parsed;
    try { parsed = new URL(url, base); } catch (err) { return null; }
    if (parsed.origin !== location.origin || !parsed.pathname.startsWith(basePath)) return null;
    try { return decodeURIComponent(parsed.pathname.slice(basePath.length)) || null; } catch (err) { return null; }
  }
  function request(path) {
    var hit = cache.get(path);
    if (hit) return hit;
    var promise = new Promise(function (resolve, reject) {
      var id = ++nextId;
      pending.set(id, { resolve: resolve, reject: reject });
      port.postMessage({ id: id, path: path });
    });
    cache.set(path, promise);
    promise.catch(function () { cache.delete(path); });
    return promise;
  }
  function blobUrl(path) {
    return request(path).then(function (msg) {
      return URL.createObjectURL(new Blob([msg.body], { type: msg.type || 'application/octet-stream' }));
    });
  }
  var queue = Promise.resolve();
  function enqueue(job) {
    queue = queue.then(job, job);
    return queue;
  }
  function insertBlob(el, path, parent, ref) {
    return enqueue(function () {
      return blobUrl(path).then(function (url) {
        return new Promise(function (resolve) {
          var copy = document.createElement(el.tagName);
          for (var i = 0; i < el.attributes.length; i++) {
            var attr = el.attributes[i];
            if (attr.name !== 'src' && attr.name !== 'href' && attr.name !== 'defer' && attr.name !== 'async')
              copy.setAttribute(attr.name, attr.value);
          }
          copy.onload = function () { if (el.onload) el.onload.call(el); resolve(); };
          copy.onerror = function (err) { if (el.onerror) el.onerror.call(el, err); resolve(); };
          if (el.tagName === 'SCRIPT') copy.src = url;
          else copy.href = url;
          var host = parent && parent.isConnected ? parent : document.head;
          host.insertBefore(copy, ref && ref.parentNode === host ? ref : null);
        });
      }).catch(function (err) {
        if (el.onerror) el.onerror.call(el, err);
      });
    });
  }
  function intercept(node, parent, ref) {
    if (!node || node.nodeType !== 1) return false;
    var path = null;
    if (node.tagName === 'SCRIPT' && node.getAttribute('src')) path = assetPath(node.getAttribute('src'));
    else if (node.tagName === 'LINK' && node.rel === 'stylesheet' && node.getAttribute('href'))
      path = assetPath(node.getAttribute('href'));
    if (!path) return false;
    insertBlob(node, path, parent, ref);
    return true;
  }
  var appendChild = Node.prototype.appendChild;
  var insertBefore = Node.prototype.insertBefore;
  var replaceChild = Node.prototype.replaceChild;
  Node.prototype.appendChild = function (node) {
    return intercept(node, this, null) ? node : appendChild.call(this, node);
  };
  Node.prototype.insertBefore = function (node, ref) {
    return intercept(node, this, ref) ? node : insertBefore.call(this, node, ref);
  };
  Node.prototype.replaceChild = function (node, old) {
    if (intercept(node, this, old)) {
      this.removeChild(old);
      return old;
    }
    return replaceChild.call(this, node, old);
  };
  function swapImage(el) {
    var href = el.getAttribute('src') || el.getAttribute('href');
    var path = href && assetPath(href);
    if (!path) return;
    blobUrl(path).then(function (url) {
      if (el.tagName === 'IMG') el.src = url;
      else el.setAttribute('href', url);
    }).catch(function () {});
  }
  var imgSrc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  if (imgSrc && imgSrc.set) {
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      configurable: true,
      enumerable: imgSrc.enumerable,
      get: imgSrc.get,
      set: function (value) {
        var path = value && assetPath(value);
        if (!path) { imgSrc.set.call(this, value); return; }
        var el = this;
        blobUrl(path).then(function (url) { imgSrc.set.call(el, url); }).catch(function () {
          imgSrc.set.call(el, 'data:,');
        });
      }
    });
  }
  function swapStyle(el) {
    var style = el.getAttribute && el.getAttribute('style');
    if (!style || style.indexOf('url(') === -1) return;
    var jobs = [];
    style.replace(/url(["']?([^"')]+)["']?)/g, function (whole, url) {
      var path = assetPath(url);
      if (path) jobs.push(blobUrl(path).then(function (blob) { return [whole, 'url("' + blob + '")']; }));
      return whole;
    });
    if (!jobs.length) return;
    Promise.all(jobs).then(function (pairs) {
      var next = el.getAttribute('style');
      if (!next) return;
      pairs.forEach(function (pair) { next = next.split(pair[0]).join(pair[1]); });
      if (next !== el.getAttribute('style')) el.setAttribute('style', next);
    }).catch(function () {});
  }
  new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) {
      var record = records[i];
      if (record.type === 'attributes') {
        if (record.attributeName === 'style') swapStyle(record.target);
        else swapImage(record.target);
      }
      for (var j = 0; j < record.addedNodes.length; j++) {
        var node = record.addedNodes[j];
        if (node.nodeType !== 1) continue;
        if (node.tagName === 'IMG' || node.tagName === 'image') swapImage(node);
        swapStyle(node);
        if (node.querySelectorAll) {
          node.querySelectorAll('img, image').forEach(swapImage);
          node.querySelectorAll('[style]').forEach(swapStyle);
        }
      }
    }
  }).observe(document.documentElement, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'href', 'style']
  });
  var NativeXHR = window.XMLHttpRequest;
  function ProxyXHR() {
    this.readyState = 0;
    this.status = 0;
    this.statusText = '';
    this.responseText = '';
    this.response = null;
    this.responseXML = null;
    this.responseType = '';
    this.withCredentials = false;
    this.timeout = 0;
    this.upload = {};
    this._listeners = {};
  }
  ProxyXHR.prototype.overrideMimeType = function () {};
  ProxyXHR.prototype.addEventListener = function (name, fn) {
    (this._listeners[name] = this._listeners[name] || []).push(fn);
  };
  ProxyXHR.prototype.removeEventListener = function (name, fn) {
    var list = this._listeners[name] || [];
    var index = list.indexOf(fn);
    if (index !== -1) list.splice(index, 1);
  };
  ProxyXHR.prototype.open = function (method, url, async) {
    this._path = assetPath(url);
    this._async = async !== false;
    this.readyState = 1;
    if (!this._path) {
      this._native = new NativeXHR();
      this._native.open(method, url, this._async);
    }
  };
  ProxyXHR.prototype.setRequestHeader = function (name, value) {
    if (this._native) this._native.setRequestHeader(name, value);
  };
  ProxyXHR.prototype.getResponseHeader = function (name) {
    if (this._native) return this._native.getResponseHeader(name);
    return name.toLowerCase() === 'content-type' ? this._type || null : null;
  };
  ProxyXHR.prototype.getAllResponseHeaders = function () {
    return this._native ? this._native.getAllResponseHeaders() : '';
  };
  ProxyXHR.prototype.abort = function () {
    this._aborted = true;
    if (this._native) this._native.abort();
  };
  ProxyXHR.prototype._finish = function (status, type, body) {
    if (this._aborted) return;
    this.status = status;
    this._type = type;
    var text = body ? new TextDecoder().decode(body) : '';
    this.responseText = text;
    if (this.responseType === 'arraybuffer') this.response = body || new ArrayBuffer(0);
    else if (this.responseType === 'blob') this.response = new Blob(body ? [body] : [], { type: type || '' });
    else if (this.responseType === 'json') {
      try { this.response = JSON.parse(text); } catch (err) { this.response = null; }
    } else if (this.responseType === 'document' || (type && type.indexOf('xml') !== -1)) {
      this.responseXML = text ? new DOMParser().parseFromString(text, 'text/xml') : null;
      this.response = this.responseType === 'document' ? this.responseXML : text;
    } else this.response = text;
    this.readyState = 4;
    if (this.onreadystatechange) this.onreadystatechange();
    if (this.onload) this.onload();
    if (this.onloadend) this.onloadend();
    var self = this;
    ['readystatechange', 'load', 'loadend'].forEach(function (name) {
      (self._listeners[name] || []).forEach(function (fn) { fn.call(self); });
    });
  };
  ProxyXHR.prototype.send = function (body) {
    if (this._native) {
      var self = this;
      this._native.onreadystatechange = function () {
        self.readyState = self._native.readyState;
        self.status = self._native.status;
        self.responseText = self._native.responseText;
        self.response = self._native.response;
        self.responseXML = self._native.responseXML;
        if (self.onreadystatechange) self.onreadystatechange();
      };
      this._native.onload = function () { if (self.onload) self.onload(); };
      this._native.onerror = function (err) { if (self.onerror) self.onerror(err); };
      this._native.responseType = this.responseType;
      this._native.send(body);
      return;
    }
    if (!this._async) {
      var text = syncText.get(this._path);
      this._finish(text == null ? 404 : 200, 'text/plain; charset=utf-8',
        text == null ? null : new TextEncoder().encode(text).buffer);
      return;
    }
    var xhr = this;
    request(this._path).then(function (msg) {
      xhr._finish(200, msg.type, msg.body);
    }).catch(function () {
      xhr._finish(404, null, null);
    });
  };
  window.XMLHttpRequest = ProxyXHR;
  var nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : input && input.url;
    var path = url && assetPath(url);
    if (!path) return nativeFetch(input, init);
    return request(path).then(function (msg) {
      return new Response(msg.body, { status: 200, headers: { 'Content-Type': msg.type || 'application/octet-stream' } });
    }).catch(function () {
      return new Response(null, { status: 404 });
    });
  };
  window.parent.postMessage(
    JSON.stringify({ event: 'drawio-asset-connect', token: document.documentElement.dataset.token }), '*', [channel.port2]);
  // Synchronous XHR cannot wait for the parent, so warm the texts Draw.io reads that way.
  ['resources/dia.txt', 'styles/default.xml', 'styles/dark-default.xml'].forEach(function (path) {
    request(path).then(function (msg) {
      syncText.set(path, new TextDecoder().decode(msg.body));
    }).catch(function () {});
  });
  function bootScript(path) {
    var el = document.createElement('script');
    return insertBlob(el, path, document.head, null);
  }
  bootScript('js/bootstrap.js').then(function () {
    return bootScript('js/main.js');
  }).then(function () {
    // The document may have finished loading while assets crossed the channel; main.js
    // waits for the load event, so release it the same way checkAllLoaded expects.
    if (document.readyState === 'complete' && typeof window.checkAllLoaded === 'function') {
      window.mxWinLoaded = true;
      window.checkAllLoaded();
    }
  }).catch(function () {
    var status = document.getElementById('geStatus');
    if (status) status.textContent = 'Draw.io could not be loaded. Please try refreshing.';
  });
})();
`;
const SHIM_HASH = createHash("sha256").update(ASSET_SHIM).digest("base64");

function entryHtml(token: string, writable: boolean, css: string): string {
	return `<!doctype html>
<html lang="en" data-token="${token}" data-readonly="${!writable}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>Draw.io</title><style>${css.replaceAll("</style", "<\\/style")}</style>
<script>${ASSET_SHIM}</script></head>
<body class="geEditor geClassic"><div id="geInfo"><div id="geStatus">Loading Draw.io…</div></div>
</body></html>`;
}

type FrameRequest = Pick<HttpRequest, "origin" | "framer" | "params">;

function headers(request: FrameRequest): Record<string, string> {
	return {
		"Access-Control-Allow-Origin": "*", // only immutable public vendor assets, without credentials
		"Cache-Control": "no-store",
		"Cross-Origin-Resource-Policy": "cross-origin", // sandbox resources have an opaque origin
		"Referrer-Policy": "no-referrer",
		"X-Content-Type-Options": "nosniff",
		// No asset origin at all: the shim (by hash) and blob URLs it mints from parent-fetched
		// assets are the only script/style/image sources, so the frame never requests unsigned.
		"Content-Security-Policy": [
			"sandbox allow-scripts",
			"default-src 'none'",
			`script-src 'sha256-${SHIM_HASH}' blob:`,
			"style-src 'unsafe-inline' blob:",
			"img-src data: blob:",
			"font-src data: blob:",
			"connect-src blob: data:",
			"object-src 'none'",
			"base-uri 'none'",
			"form-action 'none'",
			`frame-ancestors 'self'${request.framer ? ` ${request.framer}` : ""}`,
		].join("; "),
		...(request.framer ? {} : { "X-Frame-Options": "SAMEORIGIN" }),
	};
}

function assetText(body: string, mime: string, h: Record<string, string>): HttpResponse {
	// Chord refuses binary download responses to an opaque origin. Serve only verified public client assets as text.
	const raster = mime === "image/png" || mime === "image/gif";
	return { kind: "html", body, headers: { ...h, "Content-Type": raster ? "image/svg+xml" : mime } };
}

export function makeFrames(load: () => Promise<ClientAssets>) {
	const leases = new Map<string, { expires: number; writable: boolean }>();
	// One decompression and text conversion per in-flight vendor path across all leases.
	const pending = new Map<string, Promise<string | undefined>>();
	function readAsset(path: string, mime: string) {
		const existing = pending.get(path);
		if (existing) return existing;
		if (pending.size >= 16) throw new Error("Draw.io asset reader busy.");
		const result = archive()
			.then((client) => client.read(path))
			.then((bytes) => {
				if (!bytes) return undefined;
				return mime === "image/png" || mime === "image/gif"
					? rasterAsset(bytes, mime)
					: new TextDecoder("utf-8", { fatal: true }).decode(bytes);
			})
			.finally(() => pending.delete(path));
		pending.set(path, result);
		return result;
	}
	let assets: Promise<ClientAssets> | undefined;
	function archive() {
		assets ??= load().catch((err) => {
			assets = undefined;
			throw err;
		});
		return assets;
	}
	return {
		async issue(writable: boolean): Promise<string> {
			await archive();
			const now = Date.now();
			for (const [token, lease] of leases) if (lease.expires <= now) leases.delete(token);
			if (leases.size >= MAX_LEASES) {
				const oldest = leases.keys().next().value;
				if (oldest) leases.delete(oldest);
			}
			const token = randomBytes(24).toString("hex");
			leases.set(token, { expires: now + LEASE_MS, writable });
			// Use Draw.io's live media-query listener even in a chromeless, read-only frame.
			const options =
				"embed=1&proto=json&spin=1&offline=1&stealth=1&local=1&noExitBtn=1&libraries=0&lang=en&dark=auto";
			return `${FRAME_ROUTE}/${token}/index.html?${options}${writable ? "&saveAndExit=0" : "&chrome=0&toolbar=0&noSaveBtn=1&saveAndExit=0&edit=0"}`;
		},
		async handle(request: FrameRequest): Promise<HttpResponse> {
			const token = request.params.token ?? "";
			const lease = leases.get(token);
			if (!lease || lease.expires <= Date.now()) return { kind: "error", status: 404 };
			const path = request.params["*"] ?? "";
			const h = headers(request);
			if (path === "index.html") {
				try {
					const css = await readAsset("styles/grapheditor.css", "text/css; charset=utf-8");
					if (css === undefined) return { kind: "error", status: 503 };
					return { kind: "html", body: entryHtml(token, lease.writable, css), headers: h };
				} catch {
					return { kind: "error", status: 503 };
				}
			}
			const mime = assetMime(path);
			if (!mime) return { kind: "error", status: 404 };
			const override = path === "js/PreConfig.js" ? PRECONFIG : path === "js/PostConfig.js" ? POSTCONFIG : undefined;
			try {
				const body = override ?? (await readAsset(path, mime));
				return body !== undefined ? assetText(body, mime, h) : { kind: "error", status: 404 };
			} catch {
				return { kind: "error", status: 503 };
			}
		},
	};
}
