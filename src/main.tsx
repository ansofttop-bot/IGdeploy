import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ShaderGradientBackdrop } from './components/visuals/ShaderGradientBackdrop';
import { LiquidGlassDefs } from './components/visuals/LiquidGlassDefs';
import './index.css';
import './liquid-enhancements.css';

createRoot(document.getElementById('root')!).render(
  <div className="igseek-visual-shell">
    <LiquidGlassDefs />
    <ShaderGradientBackdrop />
    <div className="igseek-app-layer">
      <App />
    </div>
  </div>,
);
