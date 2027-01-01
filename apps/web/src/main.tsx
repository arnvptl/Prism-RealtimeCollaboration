import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root element #root was not found in index.html');
}

// Intentionally no <StrictMode>: double-invoked effects would create duplicate Yjs
// providers, IndexedDB connections and WebSocket connections.
createRoot(container).render(<App />);
