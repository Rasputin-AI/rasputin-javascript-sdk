import { plugin } from 'bun';
import { createRasputinBunPlugin } from '../../../node/src/auto-instrumentation/bun-plugin';

plugin(createRasputinBunPlugin({ rootDir: import.meta.dir }));
