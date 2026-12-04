import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { serve } from './serve.ts';

export default function (pi: ExtensionAPI) {
  // Neovim sets $NVIM to its socket in every terminal it starts; outside one, do nothing.
  const socket = process.env.NVIM;
  if (socket) serve(pi, socket, () => socket);
}
