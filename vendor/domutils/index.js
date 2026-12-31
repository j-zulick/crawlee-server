// cheerio 1.2.0 needs domutils 3, which has open security advisories; the fixed domutils 4 no longer exports six type checks
// that css-select 5 (used by cheerio) calls. This package is domutils 4 with those six. Remove it, and the "domutils"
// lines in package.json, once a cheerio release uses a fixed domutils itself.
export * from 'domutils-fixed';
export { isTag, isCDATA, isText, isComment, isDocument, hasChildren } from 'domhandler';
