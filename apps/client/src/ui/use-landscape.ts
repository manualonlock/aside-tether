import { useEffect, useState } from 'preact/hooks';
import { LANDSCAPE_QUERY } from '../state/layout.ts';

const query = () => (typeof matchMedia === 'function' ? matchMedia(LANDSCAPE_QUERY) : null);

/** True while the phone is sideways (see LANDSCAPE_QUERY); follows rotation. */
export function useLandscape(): boolean {
  const [on, setOn] = useState(() => query()?.matches ?? false);
  useEffect(() => {
    const mq = query();
    if (!mq) return;
    const update = () => setOn(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return on;
}
