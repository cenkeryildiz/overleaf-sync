// SPDX-License-Identifier: AGPL-3.0-only
// SIZE-02 (b): memory release for the editor's PDF preview (PDF.js 5.1.91 PDFViewer inside pdf-js-viewer-108321e8423f4015bf44.js).
// PDF.js already keeps a window of recently rendered pages (at least 10) and destroys the rest. It never cleans up while idle,
// and the editor never releases the previous compile's document. Two additions, both PDF.js's own public calls:
//  - after 30 s without rendering (PDF.js's own idle hook, `renderingQueue.onIdle`) destroy every cached page view outside the visible
//    pages (canvas, text and annotation layers, page operator lists) and clean up the document (parsed objects, decoded images; loaded fonts are kept);
//    a page that scrolls back into view renders again from the still-open document;
//  - when a new compile's document replaces the old one, clean up the old one. It is not destroyed: every document shares one PDF.js worker port
//    and destroying a document would tear down the worker connection the new document uses.
// The same function can serve any PDF.js PDFViewer (the Data File Viewer PDF viewer).
import assert from 'node:assert/strict';
export const releaseIdle = 'v=>{const keep=v._getVisiblePages().ids;for(const p of v.getCachedPageViews())keep.has(p.id)||p.destroy();v.pdfDocument?.cleanup(!0).catch(()=>{})}';
const edits = [
  ['this.linkService.setViewer(this.viewer),this.pdfCachingTransportFactory=be()}',
    `this.linkService.setViewer(this.viewer),this.viewer.renderingQueue.onIdle=()=>(${releaseIdle})(this.viewer),this.pdfCachingTransportFactory=be()}`],
  ['const o=()=>{this.viewer.setDocument(e),this.linkService.setDocument(e)}',
    'const o=()=>{const old=this.viewer.pdfDocument;this.viewer.setDocument(e),this.linkService.setDocument(e),old&&old!==e&&old.cleanup(!0).catch(()=>{})}'],
];
export function releasePdfViewer(source) {
  for (const [from, to] of edits) {
    if (source.split(to).length === 2) continue;   // already applied
    assert.equal(source.split(from).length - 1, 1, 'Unknown PDF viewer for the memory release');
    source = source.replace(from, () => to);
  }
  return source;
}
