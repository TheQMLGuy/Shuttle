// PDF.js's viewer component reads the library from globalThis.pdfjsLib, so the library is put there before
// the viewer module runs (modules run in the order they are imported).
import * as pdfjsLib from 'pdfjs-dist';
globalThis.pdfjsLib = pdfjsLib;
