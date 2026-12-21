// Writes dist/index.html into api/src/lib/shell.js. Runs in CI after every build:
// the HTML references hashed asset names that change with almost every build.

import { readFileSync, writeFileSync } from "node:fs";

const htmlUrl = new URL("../dist/index.html", import.meta.url);
const shellUrl = new URL("../api/src/lib/shell.js", import.meta.url);

const html = readFileSync(htmlUrl, "utf8");
const shell = readFileSync(shellUrl, "utf8");

const line = /^const APP_SHELL_HTML = .*$/m;
if (!line.test(shell)) {
  console.error("APP_SHELL_HTML line not found in api/src/lib/shell.js");
  process.exit(1);
}

// Function replacement, so "$" in the HTML is not treated specially
writeFileSync(shellUrl, shell.replace(line, () => `const APP_SHELL_HTML = ${JSON.stringify(html)};`));
console.log("api/src/lib/shell.js updated from dist/index.html");
