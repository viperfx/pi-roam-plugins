// Server facet for `rcarmo.office`: registers Office & tabular MIME types (`FileTypes`)
// so `pi.files` download streams serve `.docx`, `.odt`, `.xlsx`, `.ods`, `.xls`, `.pptx`, `.odp`, and `.tsv` accurately.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { fileTypes } from "@earendil-works/pi-roam/v1/files";
import { Http } from "@earendil-works/pi-roam/v1/server";
import { OFFICE_FILE_TYPES, OFFICE_RENDERER } from "./contract.ts";
import { rendererFrame } from "./renderer-frame.ts";

export default defineFacet((_host, self) => {
	fileTypes(self, OFFICE_FILE_TYPES);
	// Frame navigations carry no bearer token. Serve only the two static renderers, never a file.
	self.contribute(Http, {
		csp: { "frame-src": ["'self'"] },
		routes: { [`GET ${OFFICE_RENDERER}/:format`]: { public: true, handler: rendererFrame } },
	});
});
