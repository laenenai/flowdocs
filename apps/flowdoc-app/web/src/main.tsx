import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
// The shared editor component's base styles first, so the app stylesheet
// layered on top can override anything it needs to.
import 'flowdoc/styles.css';
import 'flowdoc-template-authoring/styles.css';
import './styles.css';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('missing #root element');
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
