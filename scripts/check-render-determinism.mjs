import { glob, readFile } from "node:fs/promises";
import { extname } from "node:path";
import { transform } from "esbuild";
import { Linter } from "eslint";

const lint = new Linter();
const config = {
  languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
  linterOptions: { noInlineConfig: true },
  rules: {
    "no-restricted-globals": [
      "error",
      { name: "Date", message: "Derive animation from the frame number." },
      {
        name: "performance",
        message: "Derive animation from the frame number.",
      },
    ],
    "no-restricted-properties": [
      "error",
      {
        object: "Math",
        property: "random",
        message: "Use a seeded generator.",
      },
    ],
  },
};

const files = process.argv.slice(2);
if (files.length === 0) {
  for await (const file of glob(
    "packages/video-components/src/components/**/*.{ts,tsx}",
  )) {
    if (!/\.test\.tsx?$/.test(file)) files.push(file);
  }
}

for (const file of files.sort()) {
  const { code } = await transform(await readFile(file, "utf8"), {
    loader: extname(file).slice(1),
    jsx: "preserve",
  });
  const errors = lint.verify(code, config);
  for (const error of errors) {
    console.error(`${file} (transpiled line ${error.line}) ${error.message}`);
    process.exitCode = 1;
  }
}
