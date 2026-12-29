import { describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { catalogMarkdown } from "./scripts/site/markdown.ts";

function render(markdown: string) {
	return new JSDOM(catalogMarkdown.parse(markdown, { async: false })).window.document;
}

describe("catalogue Markdown rendering", () => {
	test("shows inline and block raw HTML as text while preserving Markdown and code", () => {
		const doc = render('**Bold** <em>literal</em> and `a < b`.\n\n<div class="example">Block & text</div>');
		expect(doc.querySelector("strong")?.textContent).toBe("Bold");
		expect(doc.querySelector("code")?.textContent).toBe("a < b");
		expect(doc.querySelector("em, .example")).toBeNull();
		expect(doc.body.textContent).toContain('<div class="example">Block & text</div>');
		expect(doc.body.textContent).toContain("<em>literal</em>");
	});

	test("preserves fragments, relative paths, HTTP(S), mail links and literal query separators", () => {
		const doc = render(`
+[Section](#section) [Guide](../guide/#start)
+[Catalogue API](https://example.test/?q=read&copy=yes)
+[Mirror](http://example.test/) [Contact](mailto:docs@example.test)
+<https://example.test/?page=2&copy=no>
+![Report](https://example.test/report.png?page=2&copy=yes)
+`);
		expect([...doc.querySelectorAll("a")].map((element) => element.getAttribute("href"))).toEqual([
			"#section",
			"../guide/#start",
			"https://example.test/?q=read&copy=yes",
			"http://example.test/",
			"mailto:docs@example.test",
			"https://example.test/?page=2&copy=no",
		]);
		expect(doc.querySelector("img")?.getAttribute("src")).toBe("https://example.test/report.png?page=2&copy=yes");
		expect(doc.querySelector("img")?.getAttribute("alt")).toBe("Report");
	});

	test("keeps link and image labels when their URL schemes do not belong on the catalogue", () => {
		const doc = render(`
+[**Local document**](file:///guide.txt)
+[Mirror][ftp]
+![Contact picture](mailto:docs@example.test)
+![Text sample](data:text/plain,example)
+
+[ftp]: ftp://example.test/guide.txt
+`);
		expect(doc.querySelector("a, img")).toBeNull();
		expect(doc.querySelector("strong")?.textContent).toBe("Local document");
		for (const label of ["Mirror", "Contact picture", "Text sample"]) expect(doc.body.textContent).toContain(label);
	});
});
