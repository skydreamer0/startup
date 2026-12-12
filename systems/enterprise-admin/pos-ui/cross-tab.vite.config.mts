import { mergeConfig } from 'vite';
import base from './vite.config.mts';

// Keep generated test assets inside this isolated checkout, not shared dependencies.
export default mergeConfig(base, { cacheDir: '.vite-cross-tab' });
