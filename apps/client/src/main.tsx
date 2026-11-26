import { render } from 'preact';
import { App } from './app.tsx';
import '@fontsource-variable/inter';
import './styles.css';

render(<App />, document.getElementById('app')!);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
