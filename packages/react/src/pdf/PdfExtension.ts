import {defineExtension} from 'lexical';
import {PdfNode} from './PdfNode';

/**
 * Registers the optional PDF block decorator. Hosts opt in by adding this
 * extension to `CollaborativeEditor`'s `extensions` prop, so the base editor
 * bundle — and documents without PDF blocks — never include the node.
 */
export const PdfExtension = defineExtension({
  name: 'flowdoc/Pdf',
  nodes: () => [PdfNode],
});
