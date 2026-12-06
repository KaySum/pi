import { Type } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import register from './harpoon.ts';

// The tool's schema, apart from the rest: its package is Pi's, which the tests run without.
const PARAMETERS = Type.Object({
  action: Type.Union(['pin', 'unpin', 'list'].map(action => Type.Literal(action))),
  files: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
    minItems: 1, maxItems: 20, description: 'For pin and unpin: the files, from the working directory or absolute; for pin, the one to have on top first.',
  })),
});

export default (pi: ExtensionAPI) => register(pi, PARAMETERS);
