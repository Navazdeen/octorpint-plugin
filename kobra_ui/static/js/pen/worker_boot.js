// Kobra UI pen studio: the PenGPT engine's module worker (engine.js starts it with {type: "module"}).
// Module order matters: the shim runs before the engine is evaluated.
import "./caches_shim.js";
import "../../vendor/pengpt/pen_worker.js";
