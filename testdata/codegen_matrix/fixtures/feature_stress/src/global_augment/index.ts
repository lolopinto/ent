// This side-effect import must run even in a compiled, source-free app.
Object.defineProperty(globalThis, "matrixAugmentLoaded", { value: true });
