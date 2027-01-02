# Office

Check a document, spreadsheet or slide deck without another app and without risk of changing it. Agents can also pull text and tables out of these files, or write Word documents and Excel workbooks for you.

[![Office spreadsheet showing weekly film processing volumes, sales, costs and margins, with comment markers and tabs for Weekly sales and Rates.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/office-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/office-pane.png)

Download the [sample film lab workbook](https://github.com/rcarmo/pi-roam-plugins/raw/refs/heads/main/demo-data/office/lab-orders.xlsx), add it to a workspace folder and open it in **Files**. On the **Weekly sales** sheet, select the **Margin** heading twice to put the best week first. Turn on **Formulae** to see how margin comes from sales and cost, which use the prices on the **Rates** sheet. The viewer does not change the workbook.

## Inspect a spreadsheet or table

Open a file from **Files** or select its path in a message. If the file opens in another view, use **Show as** in the **File** pane to switch views.

- **Spreadsheet** (`.xlsx`, `.ods`, `.xls`) shows up to 200 columns per sheet. Use the tabs at the bottom to switch sheets. Turn on **Formulae** to see how values are calculated. **Comments** marks cells with notes. Hover over a marked cell to read its comment.
- **Grid** (`.csv`, `.tsv`) detects commas, semicolons, tabs or pipes in CSV files and always uses tabs for TSV. It handles quoted fields, including line breaks and escaped quotes, following RFC 4180. Choose **Source** to check the original text.

In either view, type in **Filter or search…** to narrow the rows. Select a column heading to sort by number, date or text. Select it again to reverse the order and a third time to clear the sort. **Show more rows** displays another 500 rows at a time. The spreadsheet shows merged cells only when no sort or filter is active.

## Export a sheet

In **Spreadsheet**, choose **CSV** or **JSON** to download the active sheet. The export uses the original sheet data, including rows hidden by a filter. Sorting the view does not change the order of the exported rows.

## Review a document or presentation

- **Document** (`.docx`) shows pages with headings, lists, tables, inline images, headers, footers and footnotes. Use **Continuous** to read without page breaks. Turn on **Changes** or **Comments** to review annotations. Search within the document or adjust the zoom with **−**, **+**, **Fit** and **100%**.
- **Presentation** (`.pptx`) lets you search across slides and zoom in on details. Use the previous and next buttons, press the left or right arrow key, or enter a slide number.

## Share the current view

In the **Office** session pane, choose **Send to Agent** to preview a reference to the open file and the current sheet or slide. If you select text within a spreadsheet or grid, the preview can include the cell addresses at either end of the selection. It leaves out cell values and document contents. You need permission to send to the session. The **File** pane’s Office previews do not show this action.

## Read and create files in Code Mode

The `rcarmo__office` tools read and write files on the conversation’s active machine: **This device** or a `pi-env` host connected by SSH or Radius.

- `rcarmo__office__doc__read` extracts structured Markdown and available metadata from all the formats above, plus `.odt` and `.odp`. These two formats have no Office viewer. Legacy `.xls` must be an OLE2 workbook; `.doc` and `.ppt` are unsupported. The input limit is 32 MiB. Use `maxChars` to change the default output limit of 100,000 characters.
- `rcarmo__office__doc__write_xlsx` creates an `.xlsx` workbook from Markdown pipe tables or `sheets: [{ name, rows }]`. It uses Markdown headings to name sheets and sets column widths automatically.
- `rcarmo__office__doc__write_docx` creates a `.docx` document from Markdown. It handles headings, bold and italic text, inline code, code blocks, external links, nested bullet and numbered lists, horizontal rules and shaded tables.

Both writers create missing parent folders. They reject symbolic links at the target and links that redirect a path in the working folder outside it. To replace an existing regular file, pass `overwrite: true`. Another process can change the target or a parent folder between the check and the write.

Use `rcarmo__office__doc__open` to show a file in the **Office** pane for everyone viewing the session. Each reader needs access through **Files**. `rcarmo__office__doc__close` closes all Office tabs in the session, or only those matching an optional `path`.

Use `rcarmo__office__doc__export_sheet({ path, sheet?, format })` to read an XLSX, ODS or XLS sheet as `csv` or `json`. Omit `sheet` for the first sheet. JSON returns typed row arrays as text, including the first row. Formulas are not run. The tool refuses oversized output instead of returning a partial export (`maxChars`, default 100,000, maximum 500,000).

## How Office handles files

The browser reads binary files or UTF-8 text through **Files** and renders them locally, without an external conversion service. Code Mode tools run in the session worker.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Env["`**Session machine**
Local or remote`"]
  subgraph Worker["Session worker"]
    Tools["`**rcarmo__office**
read · write_xlsx · write_docx`"]
  end
  subgraph Browser["Browser"]
    Docx["Document"]
    Sheet["Spreadsheet and Grid"]
    Slide["Presentation"]
  end
  Env <--> Tools
  Env --> Files["Files"]
  Files --> Docx & Sheet & Slide
```

Office accepts up to 32 MiB of file content. For ZIP packages, it verifies the headers, expanded sizes and checksums of up to 4,096 entries. Expanded data is limited to 32 MiB per entry and 128 MiB in total. Parsers receive the verified entries or a fresh ZIP made from them.

For Word files, `docx-preview` runs with `renderAltChunks: false`. Before displaying the result, Office removes scripts, frames, objects, forms, inline event handlers, external image URLs and unsafe links such as `javascript:` and `data:text/html`.

Office strips `@import`, `expression()` and external `url()` references from document styles. It applies the filtered styles inside a `ShadowRoot` using `adoptedStyleSheets`.

The spreadsheet reader checks that the package matches its extension. For XLSX it limits shared formula expansion and array formula lookups before reading cells. For ODS it checks the MIME type and manifest and caps number format lengths and the combined size of repeated cell text and metadata.

Legacy XLS uses the BIFF Workbook or Book stream from an unencrypted OLE2 file. Office checks BIFF hyperlink ranges and checks the resulting worksheet ranges before building tables. The XLSX and ODS XML budgets do not apply to BIFF. These checks do not bound every operation inside the workbook parser.

Each worksheet or delimited grid can have at most 100,000 rows and 1,024 columns. Worksheet ranges are limited to 250,000 cells across a workbook, including empty cells within those ranges. CSV and TSV count the fields present in the file. Workbooks can have up to 128 sheets and 4,096 merged regions covering at most 250,000 cells in total.

Word and PowerPoint previews run their renderers in separate sandboxed browser frames. Pi Roam serves the renderer code locally. The frames receive checked file contents from the viewer, cannot fetch external resources and are discarded when rendering finishes (Word) or the viewer closes (PowerPoint).

The spreadsheet viewer uses `@e965/xlsx` for workbook data, including number and date formats. It checks external links before displaying them. Both table viewers render cell text through React without `innerHTML`. For presentations, `pptxviewjs` draws slides on an HTML canvas and uses `chart.js` for charts.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.office
```
