import {test} from 'node:test';
import {existsSync} from 'node:fs';
import {modelRoot} from '../../platform/paths.mjs';

// Only a completely absent optional model is skipped. A partial or broken
// installation must fail the integration tests, including the real inference.
export function testWithBge(name, fn) {
  test(name, {skip: existsSync(modelRoot) ? false : '需要可选的 BGE 模型，运行 npm run setup:memory'}, fn);
}
