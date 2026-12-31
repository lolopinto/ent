// Docusaurus and html-webpack-plugin both require the old CommonJS API.
// The maintained html-minifier is ESM-only and combines the two type flags.
exports.minify = async (html, options = {}) => {
  const { minify } = await import("html-minifier");
  const {
    removeScriptTypeAttributes,
    removeStyleLinkTypeAttributes,
    sortClassName,
    ...rest
  } = options;
  return minify(html, {
    ...rest,
    removeDefaultTypeAttributes:
      removeScriptTypeAttributes && removeStyleLinkTypeAttributes,
    sortClassNames: sortClassName,
  });
};
