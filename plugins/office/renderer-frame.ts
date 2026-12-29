// pptxviewjs and JSZip install globals and listeners even on import. Load the packages' browser
// distributions only inside a disposable, opaque-origin frame, never in the web facet's realm.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import type { HttpRequest, HttpResponse } from "@earendil-works/pi-roam/v1/server";

// The frame owns the canvas and render queue. Keep only the latest slide/size while a render is busy.
const PRESENTATION = `
const canvas = document.querySelector('canvas');
let viewer, index = 0, busy = false, pending = false, timer;
async function draw() {
    if (!viewer?.isLoaded) return;
    if (busy) { pending = true; return; }
    busy = true;
    try {
        canvas.style.width = innerWidth + 'px';
        canvas.style.height = innerHeight + 'px';
        await viewer.render(canvas, { slideIndex: index, quality: 'high' });
        port.postMessage({ count: viewer.getSlideCount(), slide: viewer.getCurrentSlideIndex() });
    } catch { port.postMessage({ failed: true }); }
    finally {
        busy = false;
        if (pending) { pending = false; draw(); }
    }
}
port.onmessage = async ({ data }) => {
    index = data.index;
    if (data.bytes) {
        try {
            viewer = new PptxViewJS.PPTXViewer({ canvas, enableThumbnails: false, autoChartRerenderDelayMs: 0 });
            await viewer.loadFile(data.bytes);
            // As in pptxviewjs, redraw once for late charts, but never restore an old slide.
            setTimeout(draw, 200);
        } catch { port.postMessage({ failed: true }); return; }
    }
    draw();
};
addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(draw, 120); });
`;

const DOCUMENT = `
port.onmessage = async ({ data }) => {
    try {
        const body = document.createElement('div');
        const styles = document.createElement('div');
        await docx.renderAsync(data.bytes, body, styles, data.options);
        port.postMessage({ html: body.innerHTML, css: styles.textContent });
    } catch { port.postMessage({ failed: true }); }
};
`;

export async function rendererFrame({ nonce, framer, params }: HttpRequest): Promise<HttpResponse> {
	// Only static scripts go into this response. No workspace paths, file bytes or request parameters.
	const slides = params.format === "pptx";
	if (!slides && params.format !== "docx") return { kind: "error", status: 404 };
	const req = createRequire(pluginFile("package.json"));
	const files = [req.resolve("jszip/dist/jszip.min.js")];
	if (slides) {
		files.push(
			join(dirname(req.resolve("chart.js")), "chart.umd.js"),
			req.resolve("pptxviewjs/dist/PptxViewJS.min.js"),
		);
	} else {
		files.push(req.resolve("docx-preview"));
	}
	const sources = await Promise.all(files.map((file) => readFile(file, "utf8")));
	const boot = `
(() => {
const channel = new MessageChannel();
const port = channel.port1;
${slides ? PRESENTATION : DOCUMENT}
parent.postMessage(location.hash.slice(1), '*', [channel.port2]);
})();`;
	const scripts = [...sources, boot]
		.map((source) => `<script nonce="${nonce}">${source.replace(/<\/script/gi, "<\\/script")}\n</script>`)
		.join("");
	return {
		kind: "html",
		headers: {
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			"Content-Security-Policy": [
				"sandbox allow-scripts",
				"default-src 'none'",
				`script-src 'nonce-${nonce}'`,
				"style-src 'unsafe-inline'",
				"img-src data: blob:",
				"font-src data: blob:",
				"base-uri 'none'",
				"form-action 'none'",
				`frame-ancestors 'self'${framer ? ` ${framer}` : ""}`,
			].join("; "),
		},
		body: `<!doctype html><meta charset="utf-8"><style>body{margin:0;overflow:hidden}canvas{display:block}</style><canvas></canvas>${scripts}`,
	};
}
