import { AnnotationMode, AnnotationEditorType, getDocument, GlobalWorkerOptions, PasswordResponses } from '/pdfjs/build/pdf.mjs';
import { EventBus, PDFLinkService, PDFViewer } from '/pdfjs/web/pdf_viewer.mjs';

GlobalWorkerOptions.workerSrc = '/pdfjs/build/pdf.worker.mjs';
const node = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const events = new EventBus();
const links = new PDFLinkService({ eventBus: events });
links.externalLinkEnabled = false;
const viewer = new PDFViewer({
  container: node('scroll'), eventBus: events, linkService: links, removePageBorders: true,
  annotationMode: AnnotationMode.ENABLE, annotationEditorMode: AnnotationEditorType.DISABLE, enableAutoLinking: false,
});
links.setViewer(viewer);

function showPage(number) {
  viewer.currentPageNumber = Math.min(viewer.pagesCount, Math.max(1, Math.trunc(Number(number)) || 1));
  node('page').value = viewer.currentPageNumber;
}
function updatePage() {
  node('page').value = viewer.currentPageNumber;
  node('previous').disabled = viewer.currentPageNumber <= 1;
  node('next').disabled = viewer.currentPageNumber >= viewer.pagesCount;
}
events.on('pagesinit', () => {
  node('message').hidden = true;
  node('tools').hidden = false;
  node('count').textContent = 'of ' + viewer.pagesCount;
  node('page').max = viewer.pagesCount;
  viewer.currentScaleValue = 'page-width';
  showPage(params.get('page'));
  updatePage();
});
events.on('pagechanging', updatePage);
events.on('scalechanging', event => { node('zoom').textContent = Math.round(event.scale * 100) + '%'; });
node('previous').onclick = () => showPage(viewer.currentPageNumber - 1);
node('next').onclick = () => showPage(viewer.currentPageNumber + 1);
node('page').onchange = () => showPage(node('page').valueAsNumber);
node('in').onclick = () => viewer.increaseScale();
node('out').onclick = () => viewer.decreaseScale();
node('fit').onclick = () => { viewer.currentScaleValue = 'page-width'; };
new ResizeObserver(() => {
  if (viewer.currentScaleValue === 'page-width') viewer.currentScaleValue = 'page-width';
}).observe(node('scroll'));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && window.parent !== window) {
    event.preventDefault();
    window.parent.postMessage('close-pdf-preview', location.origin);
  }
});

const loading = getDocument({
  url: '/api/media/' + encodeURIComponent(params.get('id') || '') + '/pdf',
  cMapUrl: '/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/pdfjs/standard_fonts/',
  wasmUrl: '/pdfjs/wasm/', iccUrl: '/pdfjs/iccs/', isEvalSupported: false,
});
loading.onPassword = (unlock, reason) => {
  document.documentElement.dataset.protected = 'true';
  node('message').textContent = reason === PasswordResponses.INCORRECT_PASSWORD ? 'That password didn’t unlock the PDF.' : 'This PDF is password protected.';
  node('password').hidden = false;
  node('secret').focus();
  node('password').onsubmit = event => {
    event.preventDefault();
    const password = node('secret').value;
    node('secret').value = '';
    node('password').hidden = true;
    unlock(password);
  };
};
try {
  const pdf = await loading.promise;
  links.setDocument(pdf);
  viewer.setDocument(pdf);
} catch {
  node('message').textContent = 'This PDF could not be opened. Check that the file is available on this PC or its cloud drive.';
  window.parent.postMessage('pdf-preview-unavailable', location.origin);
}
window.addEventListener('pagehide', () => { loading.destroy().catch(() => {}); }, { once: true });
