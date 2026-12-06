import { render } from 'preact';
import { App } from './app.tsx';
import '@fontsource-variable/inter';
import './styles.css';
import { applyTheme, loadTheme } from './state/theme.ts';

// Before the first paint, so a forced theme never flashes the other one.
applyTheme(document, loadTheme());

render(<App />, document.getElementById('app')!);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
