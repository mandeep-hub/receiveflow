// Import first, then load pages with dynamic import() (static imports are
// resolved before this runs). See tsx-hooks.mjs.
import { register } from "node:module";

register(new URL("./tsx-hooks.mjs", import.meta.url));
