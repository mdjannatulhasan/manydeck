import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { startWs } from './ws';
import { initNotify } from './notify';
import './styles.css';

document.documentElement.dataset.theme = (() => { try { return localStorage.getItem('md_theme') || 'dark'; } catch { return 'dark'; } })();
initNotify();
startWs();
// NOTE: StrictMode double-mounts effects in dev; terminals attach/detach cleanly so this is safe.
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
