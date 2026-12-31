const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const test = require("node:test");

test("both docs tools resolve the local adapter, even with nested dependencies", () => {
  for (const name of ["@docusaurus/bundler", "html-webpack-plugin"]) {
    const fromTool = createRequire(require.resolve(name));
    assert.equal(
      fromTool.resolve("html-minifier-terser"),
      require.resolve("./index.cjs"),
      name,
    );
  }
});

test("Docusaurus preserves React hydration markers and code whitespace", async () => {
  const { getHtmlMinifier } = require("@docusaurus/bundler");
  const minifier = await getHtmlMinifier({ type: "terser" });
  const content =
    '<div class="z a" data-x="">hi<!-- -->there</div><pre>one  two</pre>';
  const { code, warnings } = await minifier.minify(
    content +
      '<script type="text/javascript" src="/app.js"></script>' +
      '<style type="text/css">h1 {color: red}</style>',
  );
  assert.deepEqual(warnings, []);
  assert.equal(
    code,
    content + '<script src="/app.js"></script><style>h1 {color: red}</style>',
  );
});

test("webpack still removes comments and collapses whitespace in production", async () => {
  const HtmlWebpackPlugin = require("html-webpack-plugin");
  const plugin = new HtmlWebpackPlugin({ inject: false, minify: true });
  const code = await plugin.postProcessHtml(
    { options: { mode: "production" } },
    "<div>hello     world<!-- comment --></div>",
    {},
    { headTags: [], bodyTags: [] },
  );
  assert.equal(code, "<div>hello world</div>");
});
