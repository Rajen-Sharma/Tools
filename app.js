// ============================================================
//  PDF Editor - app.js
//  Features: PDF rendering, text boxes, pen/signature, images
// ============================================================

// ── PDF.js worker ────────────────────────────────────────────
pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

// ── State ────────────────────────────────────────────────────
const state = {
  pdfDoc: null,
  pdfBytes: null,          // original ArrayBuffer
  currentPage: 1,
  totalPages: 0,
  scale: 1.5,
  tool: 'select',          // select | text | pen | image

  // drawing
  isDrawing: false,
  drawPaths: [],           // [{color, size, points:[{x,y}], page}]
  currentPath: null,
  penColor: '#e53e3e',
  penSize: 3,

  // annotations
  annotations: [],         // {type:'text'|'image', el, page, ...}
  selectedAnnotation: null,

  // pending image to place
  pendingImage: null,      // {src, naturalW, naturalH}

  // page offsets (for multi-page coordinate mapping)
  pageOffsets: [],         // [{top, height}] per page (1-indexed, so [0] unused)
};

// ── DOM refs ─────────────────────────────────────────────────
const fileInput        = document.getElementById('fileInput');
const imageInput       = document.getElementById('imageInput');
const dropZone         = document.getElementById('drop-zone');
const canvasWrapper    = document.getElementById('canvas-wrapper');
const pagesContainer   = document.getElementById('pages-container');
const drawingCanvas    = document.getElementById('drawingCanvas');
const annotationLayer  = document.getElementById('annotationLayer');
const ctx              = drawingCanvas.getContext('2d');

const btnSelect  = document.getElementById('btn-select');
const btnText    = document.getElementById('btn-text');
const btnPen     = document.getElementById('btn-pen');
const btnImage   = document.getElementById('btn-image');
const btnUndo    = document.getElementById('btn-undo');
const btnDelete  = document.getElementById('btn-delete');
const btnSave    = document.getElementById('btn-save');
const btnPrev    = document.getElementById('btn-prev');
const btnNext    = document.getElementById('btn-next');
const btnZoomIn  = document.getElementById('btn-zoom-in');
const btnZoomOut = document.getElementById('btn-zoom-out');
const penColor   = document.getElementById('penColor');
const penSize    = document.getElementById('penSize');
const currentPageEl = document.getElementById('currentPage');
const totalPagesEl  = document.getElementById('totalPages');
const zoomLevelEl   = document.getElementById('zoomLevel');
const statusTool    = document.getElementById('status-tool');
const statusMsg     = document.getElementById('status-msg');

// ── Utility ──────────────────────────────────────────────────
function setStatus(msg, timeout = 3000) {
  statusMsg.textContent = msg;
  if (timeout) setTimeout(() => { statusMsg.textContent = ''; }, timeout);
}

function setTool(tool) {
  state.tool = tool;
  [btnSelect, btnText, btnPen, btnImage].forEach(b => b.classList.remove('active'));
  const map = { select: btnSelect, text: btnText, pen: btnPen, image: btnImage };
  if (map[tool]) map[tool].classList.add('active');

  drawingCanvas.classList.toggle('active', tool === 'pen');
  annotationLayer.classList.toggle('active', tool !== 'pen');

  const labels = { select: 'Select', text: 'Text Box', pen: 'Pen / Signature', image: 'Insert Image' };
  statusTool.textContent = 'Tool: ' + (labels[tool] || tool);

  if (tool === 'image' && state.pendingImage) {
    setStatus('Click on the PDF to place the image');
  }
  deselectAnnotation();
}

// ── File Loading ─────────────────────────────────────────────
fileInput.addEventListener('change', e => {
  const file = e.target.files[0];
  if (file) loadPDF(file);
  fileInput.value = '';
});

// Drag & Drop
dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('drag-over'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
dropZone.addEventListener('drop', e => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file && file.type === 'application/pdf') loadPDF(file);
  else setStatus('Please drop a PDF file', 3000);
});

async function loadPDF(file) {
  setStatus('Loading PDF…', 0);
  const arrayBuffer = await file.arrayBuffer();
  state.pdfBytes = arrayBuffer.slice(0); // keep copy
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  state.pdfDoc = pdf;
  state.totalPages = pdf.numPages;
  state.currentPage = 1;
  state.drawPaths = [];
  state.annotations = [];
  annotationLayer.innerHTML = '';

  totalPagesEl.textContent = state.totalPages;
  dropZone.style.display = 'none';
  canvasWrapper.style.display = 'flex';

  await renderAllPages();
  setStatus('PDF loaded: ' + file.name);
}

// ── Rendering ─────────────────────────────────────────────────
async function renderAllPages() {
  pagesContainer.innerHTML = '';
  state.pageOffsets = [null]; // index 0 unused

  let cumTop = 0;
  for (let pageNum = 1; pageNum <= state.totalPages; pageNum++) {
    const page = await state.pdfDoc.getPage(pageNum);
    const viewport = page.getViewport({ scale: state.scale });

    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-page-canvas';
    canvas.dataset.page = pageNum;
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    pagesContainer.appendChild(canvas);

    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;

    state.pageOffsets.push({ top: cumTop, height: viewport.height, width: viewport.width });
    cumTop += viewport.height + 16; // 16px gap
  }

  // Size the overlay canvases to the full pages-container
  const totalW = state.pageOffsets[1] ? state.pageOffsets[1].width : 800;
  const totalH = cumTop;

  drawingCanvas.width  = totalW;
  drawingCanvas.height = totalH;
  drawingCanvas.style.width  = totalW + 'px';
  drawingCanvas.style.height = totalH + 'px';

  annotationLayer.style.width  = totalW + 'px';
  annotationLayer.style.height = totalH + 'px';

  redrawPaths();
  updatePageInfo();
}

function updatePageInfo() {
  currentPageEl.textContent = state.currentPage;
  totalPagesEl.textContent  = state.totalPages;
  zoomLevelEl.textContent   = Math.round(state.scale * 100) + '%';
}

// Which page does a canvas-relative Y coordinate fall on?
function getPageForY(y) {
  for (let p = 1; p <= state.totalPages; p++) {
    const o = state.pageOffsets[p];
    if (!o) continue;
    if (y >= o.top && y < o.top + o.height) return p;
  }
  return state.totalPages;
}

// ── Pen Drawing ──────────────────────────────────────────────
function canvasPos(e) {
  const rect = drawingCanvas.getBoundingClientRect();
  const scaleX = drawingCanvas.width  / rect.width;
  const scaleY = drawingCanvas.height / rect.height;
  return {
    x: (e.clientX - rect.left) * scaleX,
    y: (e.clientY - rect.top)  * scaleY,
  };
}

drawingCanvas.addEventListener('mousedown', e => {
  if (state.tool !== 'pen') return;
  const pos = canvasPos(e);
  state.isDrawing = true;
  state.currentPath = {
    color: state.penColor,
    size:  state.penSize,
    points: [pos],
    page: getPageForY(pos.y),
  };
  ctx.beginPath();
  ctx.moveTo(pos.x, pos.y);
});

drawingCanvas.addEventListener('mousemove', e => {
  if (!state.isDrawing || state.tool !== 'pen') return;
  const pos = canvasPos(e);
  state.currentPath.points.push(pos);

  ctx.strokeStyle = state.currentPath.color;
  ctx.lineWidth   = state.currentPath.size;
  ctx.lineCap     = 'round';
  ctx.lineJoin    = 'round';

  const pts = state.currentPath.points;
  if (pts.length >= 2) {
    const prev = pts[pts.length - 2];
    ctx.beginPath();
    ctx.moveTo(prev.x, prev.y);
    ctx.lineTo(pos.x, pos.y);
    ctx.stroke();
  }
});

drawingCanvas.addEventListener('mouseup', () => finishPath());
drawingCanvas.addEventListener('mouseleave', () => finishPath());

function finishPath() {
  if (!state.isDrawing) return;
  state.isDrawing = false;
  if (state.currentPath && state.currentPath.points.length > 1) {
    state.drawPaths.push(state.currentPath);
  }
  state.currentPath = null;
}

function redrawPaths() {
  ctx.clearRect(0, 0, drawingCanvas.width, drawingCanvas.height);
  for (const path of state.drawPaths) {
    if (!path.points.length) continue;
    ctx.strokeStyle = path.color;
    ctx.lineWidth   = path.size;
    ctx.lineCap     = 'round';
    ctx.lineJoin    = 'round';
    ctx.beginPath();
    ctx.moveTo(path.points[0].x, path.points[0].y);
    for (let i = 1; i < path.points.length; i++) {
      ctx.lineTo(path.points[i].x, path.points[i].y);
    }
    ctx.stroke();
  }
}

// ── Undo ─────────────────────────────────────────────────────
btnUndo.addEventListener('click', () => {
  if (state.drawPaths.length) {
    state.drawPaths.pop();
    redrawPaths();
    setStatus('Undone last stroke');
  }
});

// ── Text Box ─────────────────────────────────────────────────
annotationLayer.addEventListener('click', e => {
  if (state.tool === 'text') {
    const rect = annotationLayer.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    createTextBox(x, y);
  } else if (state.tool === 'image' && state.pendingImage) {
    const rect = annotationLayer.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    placeImage(x, y);
  }
});

function createTextBox(x, y) {
  const el = document.createElement('div');
  el.className = 'text-annotation';
  el.style.left   = x + 'px';
  el.style.top    = y + 'px';
  el.style.width  = '180px';
  el.style.height = '50px';

  const ta = document.createElement('textarea');
  ta.placeholder = 'Type here…';
  el.appendChild(ta);

  // 8 resize handles
  ['nw','n','ne','e','se','s','sw','w'].forEach(dir => {
    const h = document.createElement('div');
    h.className = 'resize-handle ' + dir;
    h.dataset.dir = dir;
    el.appendChild(h);
  });

  annotationLayer.appendChild(el);

  const ann = { type: 'text', el, page: getPageForY(y) };
  state.annotations.push(ann);

  makeDraggable(el, ann);
  makeResizable(el);

  // editing / idle state on textarea focus/blur
  ta.addEventListener('focus', () => {
    el.classList.add('editing');
    el.classList.remove('idle');
  });
  ta.addEventListener('blur', () => {
    el.classList.remove('editing');
    el.classList.add('idle');
  });

  // double-click to re-edit when in select mode
  el.addEventListener('dblclick', ev => {
    ev.stopPropagation();
    ta.focus();
  });

  el.addEventListener('mousedown', ev => {
    if (state.tool === 'select') { ev.stopPropagation(); selectAnnotation(ann); }
  });

  selectAnnotation(ann);
  setTimeout(() => ta.focus(), 0);
  setTool('select');
  setStatus('Text box added — type to edit, double-click to re-edit, drag to move');
}

// ── Image Annotation ─────────────────────────────────────────
imageInput.addEventListener('change', e => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = ev => {
    const img = new Image();
    img.onload = () => {
      state.pendingImage = { src: ev.target.result, naturalW: img.naturalWidth, naturalH: img.naturalHeight };
      setTool('image');
      setStatus('Click on the PDF to place the image');
    };
    img.src = ev.target.result;
  };
  reader.readAsDataURL(file);
  imageInput.value = '';
});

function placeImage(x, y) {
  const { src, naturalW, naturalH } = state.pendingImage;
  const maxW = 200;
  const w = Math.min(maxW, naturalW);
  const h = Math.round((w / naturalW) * naturalH);

  const el = document.createElement('div');
  el.className = 'image-annotation';
  el.style.left   = x + 'px';
  el.style.top    = y + 'px';
  el.style.width  = w + 'px';
  el.style.height = h + 'px';

  const img = document.createElement('img');
  img.src = src;
  el.appendChild(img);

  // 8 resize handles
  ['nw','n','ne','e','se','s','sw','w'].forEach(dir => {
    const handle = document.createElement('div');
    handle.className = 'resize-handle ' + dir;
    handle.dataset.dir = dir;
    el.appendChild(handle);
  });

  annotationLayer.appendChild(el);

  const ann = { type: 'image', el, page: getPageForY(y) };
  state.annotations.push(ann);

  makeDraggable(el, ann);
  makeResizable(el);

  el.addEventListener('mousedown', ev => {
    if (state.tool === 'select') { ev.stopPropagation(); selectAnnotation(ann); }
  });

  state.pendingImage = null;
  setTool('select');
  selectAnnotation(ann);
  setStatus('Image placed — drag to move, drag handles to resize');
}

// ── Select / Deselect ─────────────────────────────────────────
function selectAnnotation(ann) {
  deselectAnnotation();
  state.selectedAnnotation = ann;
  ann.el.classList.add('selected');
}

function deselectAnnotation() {
  if (state.selectedAnnotation) {
    state.selectedAnnotation.el.classList.remove('selected');
    state.selectedAnnotation = null;
  }
}

annotationLayer.addEventListener('mousedown', e => {
  if (e.target === annotationLayer && state.tool === 'select') deselectAnnotation();
});

// ── Delete ────────────────────────────────────────────────────
btnDelete.addEventListener('click', () => {
  if (state.selectedAnnotation) {
    state.selectedAnnotation.el.remove();
    state.annotations = state.annotations.filter(a => a !== state.selectedAnnotation);
    state.selectedAnnotation = null;
    setStatus('Annotation deleted');
  }
});

document.addEventListener('keydown', e => {
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedAnnotation) {
    const focused = document.activeElement;
    if (focused && focused.tagName === 'TEXTAREA') return;
    btnDelete.click();
  }
});

// ── Drag & Resize helpers ─────────────────────────────────────
function makeDraggable(el, ann) {
  let startX, startY, origLeft, origTop, dragging = false;

  el.addEventListener('mousedown', e => {
    if (e.target.classList.contains('resize-handle')) return;
    if (e.target.tagName === 'TEXTAREA') return;
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    origLeft = parseInt(el.style.left) || 0;
    origTop  = parseInt(el.style.top)  || 0;
    e.preventDefault();
  });

  document.addEventListener('mousemove', e => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    el.style.left = (origLeft + dx) + 'px';
    el.style.top  = (origTop  + dy) + 'px';
  });

  document.addEventListener('mouseup', () => { dragging = false; });
}

function makeResizable(el) {
  el.querySelectorAll('.resize-handle').forEach(handle => {
    let startX, startY, origLeft, origTop, origW, origH, resizing = false;
    const dir = handle.dataset.dir;

    handle.addEventListener('mousedown', e => {
      resizing = true;
      startX   = e.clientX;
      startY   = e.clientY;
      origLeft = parseInt(el.style.left) || 0;
      origTop  = parseInt(el.style.top)  || 0;
      origW    = el.offsetWidth;
      origH    = el.offsetHeight;
      e.preventDefault();
      e.stopPropagation();
    });

    document.addEventListener('mousemove', e => {
      if (!resizing) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      let newL = origLeft, newT = origTop, newW = origW, newH = origH;

      if (dir.includes('e')) newW = Math.max(60, origW + dx);
      if (dir.includes('s')) newH = Math.max(30, origH + dy);
      if (dir.includes('w')) { newW = Math.max(60, origW - dx); newL = origLeft + (origW - newW); }
      if (dir.includes('n')) { newH = Math.max(30, origH - dy); newT = origTop  + (origH - newH); }

      el.style.left   = newL + 'px';
      el.style.top    = newT + 'px';
      el.style.width  = newW + 'px';
      el.style.height = newH + 'px';
    });

    document.addEventListener('mouseup', () => { resizing = false; });
  });
}

// ── Tool buttons ─────────────────────────────────────────────
btnSelect.addEventListener('click', () => setTool('select'));
btnText.addEventListener('click', () => {
  if (!state.pdfDoc) { setStatus('Please open a PDF first'); return; }
  setTool('text');
  setStatus('Click on the PDF to add a text box');
});
btnPen.addEventListener('click', () => {
  if (!state.pdfDoc) { setStatus('Please open a PDF first'); return; }
  setTool('pen');
  setStatus('Draw freely on the PDF');
});
document.getElementById('btn-image-upload').addEventListener('click', e => {
  if (!state.pdfDoc) { e.preventDefault(); setStatus('Please open a PDF first'); }
});

// ── Pen options ───────────────────────────────────────────────
penColor.addEventListener('input', e => { state.penColor = e.target.value; });
penSize.addEventListener('input',  e => { state.penSize  = parseInt(e.target.value); });

// ── Zoom ─────────────────────────────────────────────────────
btnZoomIn.addEventListener('click',  () => changeZoom(0.2));
btnZoomOut.addEventListener('click', () => changeZoom(-0.2));

async function changeZoom(delta) {
  if (!state.pdfDoc) return;
  state.scale = Math.max(0.5, Math.min(3.0, state.scale + delta));
  await renderAllPages();
  // re-render annotations at new scale (simple approach: keep pixel positions)
}

// ── Page navigation ───────────────────────────────────────────
btnPrev.addEventListener('click', () => {
  if (state.currentPage > 1) { state.currentPage--; scrollToPage(state.currentPage); }
});
btnNext.addEventListener('click', () => {
  if (state.currentPage < state.totalPages) { state.currentPage++; scrollToPage(state.currentPage); }
});

function scrollToPage(pageNum) {
  const canvas = pagesContainer.querySelector(`[data-page="${pageNum}"]`);
  if (canvas) canvas.scrollIntoView({ behavior: 'smooth', block: 'start' });
  updatePageInfo();
}

// Track current page via scroll
document.getElementById('main').addEventListener('scroll', () => {
  if (!state.pdfDoc) return;
  const scrollTop = document.getElementById('main').scrollTop;
  for (let p = state.totalPages; p >= 1; p--) {
    const o = state.pageOffsets[p];
    if (o && scrollTop + 100 >= o.top + 24) { // 24 = wrapper padding
      state.currentPage = p;
      currentPageEl.textContent = p;
      break;
    }
  }
});

// ── Save PDF ─────────────────────────────────────────────────
btnSave.addEventListener('click', savePDF);

async function savePDF() {
  if (!state.pdfDoc) { setStatus('No PDF open'); return; }
  setStatus('Generating PDF…', 0);

  try {
    const { PDFDocument, rgb, StandardFonts } = PDFLib;

    // Load original PDF
    const pdfLibDoc = await PDFDocument.load(state.pdfBytes);
    const pages = pdfLibDoc.getPages();

    // ── Embed drawn strokes ────────────────────────────────
    for (const path of state.drawPaths) {
      if (path.points.length < 2) continue;
      const pageIndex = (path.page || 1) - 1;
      if (pageIndex >= pages.length) continue;
      const pdfPage = pages[pageIndex];
      const { height: pageH } = pdfPage.getSize();
      const pageOffset = state.pageOffsets[path.page || 1];
      if (!pageOffset) continue;
      const offsetTop = pageOffset.top;

      // Draw each segment
      const color = hexToRgb(path.color);
      for (let i = 1; i < path.points.length; i++) {
        const p1 = path.points[i - 1];
        const p2 = path.points[i];
        // Convert canvas coords to PDF coords (flip Y)
        const x1 = (p1.x) / state.scale;
        const y1 = pageH - (p1.y - offsetTop) / state.scale;
        const x2 = (p2.x) / state.scale;
        const y2 = pageH - (p2.y - offsetTop) / state.scale;

        pdfPage.drawLine({
          start: { x: x1, y: y1 },
          end:   { x: x2, y: y2 },
          thickness: path.size / state.scale,
          color: rgb(color.r, color.g, color.b),
          opacity: 0.9,
        });
      }
    }

    // ── Embed text boxes ───────────────────────────────────
    const font = await pdfLibDoc.embedFont(StandardFonts.Helvetica);

    for (const ann of state.annotations) {
      if (ann.type !== 'text') continue;
      const ta = ann.el.querySelector('textarea');
      const text = ta ? ta.value.trim() : '';
      if (!text) continue;

      const pageIndex = (ann.page || 1) - 1;
      if (pageIndex >= pages.length) continue;
      const pdfPage = pages[pageIndex];
      const { height: pageH } = pdfPage.getSize();
      const pageOffset = state.pageOffsets[ann.page || 1];
      if (!pageOffset) continue;

      const elLeft = parseInt(ann.el.style.left);
      const elTop  = parseInt(ann.el.style.top);
      const elW    = ann.el.offsetWidth;
      const elH    = ann.el.offsetHeight;

      const pdfX = elLeft / state.scale;
      const pdfY = pageH - (elTop - pageOffset.top) / state.scale - elH / state.scale;

      const fontSize = 12;
      const lines = text.split('\n');
      let lineY = pdfY + (elH / state.scale) - fontSize;

      for (const line of lines) {
        if (!line) { lineY -= fontSize + 2; continue; }
        pdfPage.drawText(line, {
          x: pdfX + 4,
          y: lineY,
          size: fontSize,
          font,
          color: rgb(0.1, 0.1, 0.1),
          maxWidth: elW / state.scale - 8,
        });
        lineY -= fontSize + 2;
      }
    }

    // ── Embed images ───────────────────────────────────────
    for (const ann of state.annotations) {
      if (ann.type !== 'image') continue;
      const imgEl = ann.el.querySelector('img');
      if (!imgEl) continue;

      const pageIndex = (ann.page || 1) - 1;
      if (pageIndex >= pages.length) continue;
      const pdfPage = pages[pageIndex];
      const { height: pageH } = pdfPage.getSize();
      const pageOffset = state.pageOffsets[ann.page || 1];
      if (!pageOffset) continue;

      const elLeft = parseInt(ann.el.style.left);
      const elTop  = parseInt(ann.el.style.top);
      const elW    = ann.el.offsetWidth;
      const elH    = ann.el.offsetHeight;

      const pdfX = elLeft / state.scale;
      const pdfY = pageH - (elTop - pageOffset.top + elH) / state.scale;
      const pdfW = elW / state.scale;
      const pdfH = elH / state.scale;

      const src = imgEl.src;
      let embeddedImg;
      try {
        if (src.startsWith('data:image/png') || src.toLowerCase().includes('.png')) {
          const imgBytes = await fetch(src).then(r => r.arrayBuffer());
          embeddedImg = await pdfLibDoc.embedPng(imgBytes);
        } else {
          const imgBytes = await fetch(src).then(r => r.arrayBuffer());
          embeddedImg = await pdfLibDoc.embedJpg(imgBytes);
        }
        pdfPage.drawImage(embeddedImg, { x: pdfX, y: pdfY, width: pdfW, height: pdfH });
      } catch (imgErr) {
        console.warn('Could not embed image:', imgErr);
      }
    }

    // ── Download ───────────────────────────────────────────
    const pdfBytesOut = await pdfLibDoc.save();
    const blob = new Blob([pdfBytesOut], { type: 'application/pdf' });
    const url  = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'edited.pdf';
    a.click();
    URL.revokeObjectURL(url);

    setStatus('PDF saved successfully!');
  } catch (err) {
    console.error(err);
    setStatus('Error saving PDF: ' + err.message);
  }
}

// ── Helpers ───────────────────────────────────────────────────
function hexToRgb(hex) {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result ? {
    r: parseInt(result[1], 16) / 255,
    g: parseInt(result[2], 16) / 255,
    b: parseInt(result[3], 16) / 255,
  } : { r: 0, g: 0, b: 0 };
}

// ── Init ──────────────────────────────────────────────────────
setTool('select');
