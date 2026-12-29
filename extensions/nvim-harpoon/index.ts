import { Type } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import register from './harpoon.ts';

// The tool's schema, apart from the rest: its package is Pi's, which the tests run without.
const PARAMETERS = Type.Object({
  action: Type.Union(['pin', 'unpin', 'list'].map(action => Type.Literal(action))),
  files: Type.Optional(Type.Array(Type.Union([
    Type.String({ minLength: 1, maxLength: 4096, description: 'A file, from the working directory or absolute.' }),
    Type.Object({
      file: Type.String({ minLength: 1, maxLength: 4096, description: 'The file, from the working directory or absolute.' }),
      line: Type.Optional(Type.Integer({ minimum: 1, description: 'For pin: the line the user\'s first jump to it puts their cursor on.' })),
    }),
  ]), {
    minItems: 1, maxItems: 20, description: 'For pin and unpin: the files; for pin, the one to have on top first, each a path or { file, line }.',
  })),
});

export default (pi: ExtensionAPI) => register(pi, PARAMETERS);
