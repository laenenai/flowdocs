declare module '*pdfium.mjs' {
  export const PDFiumLibrary: {
    init(options: {wasmBinary: BufferSource}): Promise<object>;
  };
}
