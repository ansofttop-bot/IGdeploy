import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import './liquid-enhancements.css';

createRoot(document.getElementById('root')!).render(
  <div className="igseek-visual-shell"><App /></div>,
);
